# AI Usage Control · Codexy

Dashboard para acompanhar contas Claude Code e Codex por e-mail, com disponibilidade em 5 horas e 7 dias, horários de renovação, histórico, estimativa de esgotamento e alertas no WhatsApp via Evolution API v2.

## Servidor

Requer Docker com Compose. Para rodar fora do Docker, use Node.js 20 ou superior e execute `npm ci` e `npm start` com as variáveis de ambiente abaixo.

1. Copie `.env.example` para `.env`, limite a leitura com `chmod 600 .env` e preencha `ADMIN_TOKEN` e `INGEST_TOKEN` com valores aleatórios diferentes de pelo menos 24 caracteres. Gere cada um com `openssl rand -hex 32`. Fora do Docker, carregue o arquivo com `node --env-file=.env src/server.js`.
2. Execute `docker compose up -d --build` e confira a saúde com `docker compose ps` e `curl -fsS http://127.0.0.1:3030/healthz`.
3. Acesse `http://127.0.0.1:3030` e use o token de administrador para cadastrar as contas e emitir suas chaves individuais.

O Compose publica o painel no loopback da VPS. Para acessá-lo de outra máquina, mantenha um túnel aberto:

```bash
ssh -N -o ExitOnForwardFailure=yes -L 13030:127.0.0.1:3030 usuario@vps
```

Acesse `http://127.0.0.1:13030`. Para acesso permanente de várias estações, use uma rede privada ou proxy HTTPS com autenticação adicional, limitação de requisições e encaminhamento do cabeçalho de autorização. O painel também aceita o túnel para ingestão. Faça backups do volume `usage_data` com a aplicação parada ou via mecanismo de backup do SQLite.

## Coletores autorizados

Cada conta tem uma chave de coleta independente. Gere-a no cartão da conta. O endpoint administrativo `POST /api/accounts/:id/collector-token` emite ou troca a chave, e `DELETE` na mesma rota revoga a chave. O servidor armazena seu hash e restringe a ingestão ao provedor, UUID e e-mail cadastrados. A chave só permite escrever leituras. `INGEST_TOKEN` mantém a compatibilidade com clientes existentes. Guarde-o no servidor.

Em cada perfil local, defina `USAGE_READINGS_URL` como `http://127.0.0.1:13030/api/readings` com o túnel acima ou a URL HTTPS do painel. Defina `USAGE_COLLECTOR_TOKEN` com a chave daquele perfil. Guarde essas variáveis em um arquivo privado fora do repositório e carregue-o antes de executar o coletor. Os processos dos CLIs não recebem essas duas variáveis. Senhas, sessões e credenciais OAuth permanecem na máquina autenticada.

### Codex

Use um [Codex CLI compatível com App Server](https://developers.openai.com/codex/app-server), autenticado com ChatGPT. Para múltiplas contas, use um `CODEX_HOME` separado para cada perfil e faça o login manualmente no perfil correspondente. Informe o UUID e o mesmo e-mail usado no cadastro:

```bash
CODEX_HOME=/caminho/privado/do/perfil node /caminho/ai-usage-control/collectors/codex.js UUID conta@example.com
```

Depois de uma execução bem-sucedida, agende a mesma chamada a cada cinco minutos na máquina autenticada, com o túnel/rede e as variáveis do perfil disponíveis. O coletor consulta o e-mail via `account/read` e os limites via `account/rateLimits/read`, sem iniciar turnos de modelo. Apenas o bucket geral do Codex e as janelas de 300 e 10080 minutos são aceitos. As outras durações permanecem indisponíveis para este painel.

### Claude Code

Use o [`statusLine` documentado pelo Claude Code](https://code.claude.com/docs/en/statusline). Crie um script para cada perfil, fora do repositório. Exemplo para um ambiente Linux:

```sh
#!/bin/sh
set -eu
. /caminho/privado/claude-perfil.env
export USAGE_READINGS_URL USAGE_COLLECTOR_TOKEN
exec /caminho/do/node /caminho/ai-usage-control/collectors/claude.js UUID conta@example.com
```

Torne o script executável e configure `statusLine` no arquivo de configurações do perfil. Se já houver um comando, preserve-o em um script que encaminhe o JSON recebido aos dois consumidores.

```json
{
  "statusLine": {
    "type": "command",
    "command": "/caminho/privado/claude-usage.sh"
  }
}
```

Inicie Claude Code com o perfil correto, usando um `CLAUDE_CONFIG_DIR` separado por conta. Mantenha cada sessão vinculada ao seu perfil e reinicie a sessão se trocar a conta do perfil. O campo de limites surge após a primeira resposta da API nas assinaturas compatíveis. A coleta acompanha sessões ativas e depende das janelas que o Claude expõe no JSON. O coletor confirma o e-mail via [`claude auth status`](https://code.claude.com/docs/en/cli-reference) e envia somente a identidade cadastrada, percentuais e renovação. O JSON do terminal e o caminho do transcript ficam locais.

### Leituras e projeção

- O painel marca a leitura como desatualizada após 20 minutos. Um prazo passado invalida a disponibilidade daquela janela até chegar uma nova leitura.
- Percentuais ausentes ficam vazios. As leituras com fonte `manual-test` ficam no histórico da API para diagnóstico e são excluídas dos indicadores, da projeção e dos alertas.
- A projeção usa a tendência linear de pelo menos três leituras válidas da mesma janela de renovação, ao longo de pelo menos dez minutos. O painel mostra se a estimativa de esgotamento antecede a renovação.
- O cadastro de OpenRouter permanece disponível para compatibilidade com o MVP. Os coletores entregues são Claude Code e Codex.

## Alertas por WhatsApp

Configure uma [Evolution API v2](https://github.com/evolution-foundation/evolution-api) existente com uma instância conectada e um destinatário autorizado. Preencha na VPS:

| Variável | Valor |
| --- | --- |
| `EVOLUTION_URL` | URL interna da Evolution ou URL HTTPS. Para uma Evolution publicada na mesma VPS na porta 8080, o Compose suporta `http://host.docker.internal:8080`. |
| `EVOLUTION_API_KEY` | Chave com acesso àquela instância. Prefira uma chave de instância. |
| `EVOLUTION_INSTANCE` | Nome da instância conectada. |
| `WHATSAPP_NUMBER` | Número internacional com DDI e DDD, em dígitos. |

Recrie o serviço com `docker compose up -d` após editar o arquivo. O botão **Enviar teste** usa o destinatário configurado. As leituras reais geram alertas a partir de 80% utilizado e novamente no esgotamento, por conta e janela. A fila local tenta novamente em falhas transitórias enquanto o prazo estiver válido. O estado **Aceito pela Evolution** indica que a API devolveu um identificador de mensagem. A confirmação de recebimento deve ser feita no WhatsApp. Um timeout após a Evolution aceitar uma mensagem pode resultar em uma repetição durante a retentativa.

## Testes e evolução

Execute `npm ci`, `npm test` e `npm audit --omit=dev`. Os testes usam banco temporário, identidades reservadas e processos de teste locais. A validação operacional deve conferir uma leitura de cada perfil autorizado e comparar percentuais e horários com o provedor.

1. Operar um perfil de cada provedor e comparar a leitura ao painel oficial.
2. Ativar os demais perfis, validar renovações reais e observar a atualização por sete dias.
3. Implantar backup periódico, monitoramento de serviço e acesso HTTPS privado quando houver uma URL de operação.
4. Usar o histórico real para calibrar a projeção e avaliar resumos, alertas de indisponibilidade e confirmação de entrega por callback da Evolution.

Licença MIT.
