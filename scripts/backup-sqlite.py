"""Cria um backup SQLite consistente e testa a restauração em cópia isolada."""
import argparse
from contextlib import closing
import csv
from datetime import datetime, timezone
import getpass
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess


def restrict_directory(path):
    if os.name != "nt":
        return
    row = subprocess.check_output(["whoami.exe", "/user", "/fo", "csv", "/nh"], text=True)
    sid = next(csv.reader(row.splitlines()))[1]
    subprocess.run([
        "icacls.exe", str(path), "/grant:r", f"*{sid}:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F",
    ], check=True, stdout=subprocess.DEVNULL)
    subprocess.run(["icacls.exe", str(path), "/inheritance:r"], check=True, stdout=subprocess.DEVNULL)


def open_readonly(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=10)


def copy_database(source, target):
    # O arquivo novo herda a proteção da pasta e não pode sobrescrever outro backup.
    with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb"):
        pass
    with closing(open_readonly(source)) as from_db, closing(sqlite3.connect(target)) as to_db:
        from_db.backup(to_db)


def verify(path):
    with closing(open_readonly(path)) as database:
        if database.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise RuntimeError("Falha na integridade do SQLite.")
        if database.execute("PRAGMA foreign_key_check").fetchone() is not None:
            raise RuntimeError("Chaves estrangeiras inconsistentes.")
        tables = database.execute("""
            SELECT name FROM sqlite_schema
            WHERE type = 'table' AND substr(name, 1, 7) != 'sqlite_' ORDER BY name
        """).fetchall()
        counts = {}
        for (name,) in tables:
            identifier = '"' + name.replace('"', '""') + '"'
            counts[name] = database.execute(f"SELECT COUNT(*) FROM {identifier}").fetchone()[0]
        return {
            "user_version": database.execute("PRAGMA user_version").fetchone()[0],
            "counts": counts,
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Caminho completo do SQLite existente")
    parser.add_argument("directory", type=Path, help="Diretório privado novo para a cópia e a restauração")
    args = parser.parse_args()

    source = args.source.resolve(strict=True)
    directory = args.directory.resolve()
    directory.mkdir(mode=0o700, exist_ok=False)
    restrict_directory(directory)
    target = directory / "glicsense.sqlite"
    restored = directory / "restauracao" / "glicsense.sqlite"
    restored.parent.mkdir(mode=0o700)

    copy_database(source, target)
    backup = verify(target)
    copy_database(target, restored)
    if verify(restored) != backup:
        raise RuntimeError("Divergência de versão ou contagens na restauração.")
    with target.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    manifest = {
        "verified_at_utc": datetime.now(timezone.utc).isoformat(),
        "operator": getpass.getuser(),
        "source": str(source),
        "backup": str(target),
        "backup_sha256": digest,
        "restored_copy": str(restored),
        "verified_integrity": True,
        **backup,
    }
    with (directory / "manifesto.json").open("x", encoding="utf-8") as file:
        json.dump(manifest, file, indent=2, ensure_ascii=False)
        file.write("\n")
    print("Backup e restauração conferidos. Manifesto em", directory / "manifesto.json")


if __name__ == "__main__":
    main()
