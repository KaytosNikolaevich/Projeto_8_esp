# Backup e recuperação

## Restaurar código em um ambiente isolado

O manifesto privado da execução identifica o espelho, o bundle, o SHA-256, o responsável, a data e o commit de origem `878bf9f7ab51240b45fb3c889adabbd225996018`. Contém o resultado da comparação de todas as referências locais do espelho com a restauração. O bundle cobre o histórico Git anunciado pelo remoto. Banco local, credenciais, arquivos de trabalho e metadados externos exigem armazenamento próprio.

Em um diretório novo, confira o SHA-256 com o manifesto e teste a leitura do código restaurado.

```powershell
$bundle = Read-Host 'Caminho privado de glicsense.bundle'
Get-FileHash -LiteralPath $bundle -Algorithm SHA256
git clone $bundle GlicSense-restaurado
git -C GlicSense-restaurado fsck --full
git -C GlicSense-restaurado rev-parse main
```

## SQLite v0 para v1

O servidor usa `data/glicsense.sqlite` ou `DATA_DIRECTORY/glicsense.sqlite`. A migração preserva IDs e os JSONs existentes. Colunas e tabelas da integração são acrescentadas em transação via `PRAGMA user_version`, com checagem das chaves estrangeiras. Medições v0 passam a `LEGACY`. Em instalações novas, o servidor cria v1 diretamente. Após a primeira migração, a inicialização seguinte verifica a versão e o tipo da base.

1. Localize a base no computador ou servidor responsável e registre o commit do serviço instalado. Coordene uma janela de manutenção e finalize o processo Node.js com Ctrl+C no terminal ou o comando de parada do serviço. Confirme que os processos de escrita terminaram.
2. Crie um snapshot pré-migração com o utilitário abaixo. Ele usa a API de backup do SQLite, que inclui dados confirmados no WAL. O utilitário cria uma pasta privada nova, checa integridade, chaves estrangeiras e contagens, testa a restauração em outro arquivo e grava o SHA-256 em um manifesto. Mantenha a pasta sob controle da equipe. [API de backup do SQLite](https://www.sqlite.org/backup.html).
3. Teste a migração em uma cópia independente da base verificada. Aponte `DATA_DIRECTORY` para a cópia, execute com `GLICSENSE_ALLOW_MIGRATION=1` e confirme os IDs históricos, contagens e que as medições anteriores aparecem como `LEGACY`. Reinicie essa cópia e confira a reexecução.
4. Após autorização e verificação da cópia, pare o serviço experimental, atualize o código para a versão aprovada e migre a base autorizada. Tire um segundo snapshot em outra pasta privada antes de retomar as coletas. Remova a variável de autorização de migração após validar a nova versão.

```powershell
$source = Read-Host 'Caminho completo do SQLite existente'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-ffff'
$target = Join-Path $env:LOCALAPPDATA "GlicSense-db-pre-$stamp"
python scripts/backup-sqlite.py $source $target
Get-Content -LiteralPath (Join-Path $target 'manifesto.json')
```

No PowerShell, para o ensaio da cópia.

```powershell
$env:DATA_DIRECTORY = Read-Host 'Pasta da cópia autorizada'
$env:HOST = '127.0.0.1'
$env:GLICSENSE_ALLOW_MIGRATION = '1'
npm.cmd start
```

Use uma pasta nova para o snapshot pós-migração. O utilitário requer Python 3.11 ou superior. No Windows ele restringe a ACL da pasta ao usuário atual e ao sistema. O manifesto contém caminhos, versão, SHA e contagens agregadas. Mantenha os manifestos e as bases em armazenamento privado.

## Ensaio de rollback

1. Trabalhe em uma pasta de restauração separada da produção. Use o bundle para obter o código compatível com o backup pré-migração. Use o utilitário de backup para materializar uma nova cópia do SQLite v0 a partir do snapshot verificado.
2. No checkout de origem, aponte `DATA_DIRECTORY` para a pasta da nova cópia isolada, use `HOST=127.0.0.1`, instale as dependências com `npm.cmd ci` e inicie o servidor. Confira `GET /api/summary` e `GET /api/sessions/:id/measurements` com as contagens, IDs e JSON originais.
3. Registre o resultado. Para rollback em produção, reserve uma janela autorizada e preserve uma cópia recente do banco ativo. Registros criados depois do snapshot pré-migração exigem reconciliação antes da troca do serviço.

O ensaio desta entrega restaurou a base sintética v0, validou a migração v1 em cópia e iniciou o servidor original a partir do bundle com a cópia restaurada.
