# Sincronização com o Google Sheets

Cada PC pode rodar a mesma branch localmente, com seu SQLite e seu ESP32. A planilha é o histórico compartilhado. Os dados já enviados podem ser consultados por outros PCs autorizados com internet mesmo depois de desligar o PC de origem.

## Configurar a planilha da equipe

1. Abra uma planilha nativa do Google Sheets em um Drive autorizado para os dados do projeto. Compartilhe o arquivo com a equipe pela própria interface do Google.
2. Em **Extensões → Apps Script**, cole o conteúdo de [GlicSense.gs](../google-apps-script/GlicSense.gs). Em **Configurações do projeto → Propriedades do script**, adicione `GLICSENSE_SPREADSHEET_ID` com o ID entre `/d/` e `/edit` na URL da planilha. Adicione `GLICSENSE_SYNC_TOKEN` com uma credencial aleatória de 64 caracteres hexadecimais, gerada no seu terminal local.

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

3. Implante como **Aplicativo da Web** com execução pela conta responsável pela planilha. Essa conta deve autorizar o acesso do Apps Script ao Google Sheets. O código usa o ID configurado para acessar a planilha. A opção **Qualquer pessoa**, quando disponível na conta, permite que o processo Node envie a requisição HTTPS com a credencial do script. Cada chamada exige essa credencial. Use as permissões da planilha para autorizar as pessoas que podem abrir o link. [Implantação de aplicativos da Web no Apps Script](https://developers.google.com/apps-script/guides/web).
4. Guarde a URL publicada que termina em `/exec`. A integração cria a aba **GlicSense** no primeiro envio. Preserve os cabeçalhos e as colunas de ID e revisão para que os cadastros e resultados possam ser atualizados na mesma linha.

## Configurar cada PC uma vez

1. Baixe ou atualize o repositório na branch `conexao-com-api` e instale as dependências com `npm.cmd ci`.
2. Crie um arquivo `.env` na raiz local. Preencha a URL do script, a credencial do script e uma credencial local exclusiva para o operador. A credencial local deve ter pelo menos 24 caracteres permitidos. Pode usar o comando anterior para gerar outra credencial. O arquivo `.env` está ignorado pelo Git.

   ```dotenv
   GLICSENSE_SHEETS_URL=https://script.google.com/macros/s/SEU_ID_DE_IMPLANTACAO/exec
   GLICSENSE_SHEETS_TOKEN=COLE_A_CREDENCIAL_DO_SCRIPT
   GLICSENSE_OPERATOR_TOKEN=COLE_UMA_CREDENCIAL_LOCAL_DO_OPERADOR
   ```

3. Execute `npm.cmd run start:sync` e abra `http://127.0.0.1:3000`. Entre com a credencial local do operador. **Histórico compartilhado** mostra os registros recentes e o botão **Abrir planilha**. Para coleta real com o ESP32, configure também a credencial e a rede do dispositivo conforme o [roteiro de bancada](bancada.md).

## O que é sincronizado

- O envio inclui novas sessões e novas medições salvas depois da ativação da integração naquela base local. Se uma medição nova usar uma sessão anterior, envia também os campos de referência dessa sessão. Cada instalação gera IDs globais próprios.
- A planilha recebe o código do participante, sessão, estado, referência e o resumo disponível da tentativa aceita. Observações, idade, sexo, diagnósticos completos e amostras brutas ficam no armazenamento local.
- O cadastro e a coleta são confirmados primeiro no SQLite. A sincronização consulta a planilha na inicialização e processa a fila em ciclos. Durante a falta de internet, mantém o histórico já consultado na tela e retoma o envio quando a rede estiver disponível e o GlicSense estiver rodando.
- Uma repetição de envio com o mesmo ID e revisão reaproveita a linha existente. Quando a medição muda de estado, a próxima revisão atualiza essa linha. A tela local mostra até 200 registros compartilhados. O link abre o histórico completo da planilha.
- Instalações independentes usam pastas de dados independentes. Ao mover uma instalação para outro PC, pare o processo de origem e preserve juntos `glicsense.sqlite` e `glicsense-sync.sqlite`. O segundo arquivo contém a identidade da instalação, a fila, as confirmações e o histórico que já foi consultado.
- A simulação usa seu banco próprio e conserva o envio ao Google desligado. Para experimentar com o Google, use primeiro uma planilha de teste e um diretório isolado de dados, com registros fictícios.
