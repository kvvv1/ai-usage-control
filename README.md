# AI Usage Control — Codexy

Dashboard para múltiplas contas Claude, Codex e OpenRouter com identificação por e-mail, indicadores de 5 horas e semanais, histórico e alertas para n8n/WhatsApp.

> **MVP inicial.** Dashboard e API estão implementados, mas **a coleta automática de consumo ainda não está implementada**. Não trate dados de teste como limites reais. Nenhuma conta foi conectada ou consultada.

## Executar

1. Tenha Docker e Docker Compose.
2. Copie `.env.example` para `.env`.
3. Preencha `ADMIN_TOKEN` e `INGEST_TOKEN` com dois valores aleatórios diferentes de 24+ caracteres.
4. Execute `docker compose up --build -d`.
5. Acesse `http://localhost:3030` e conecte usando o token administrador.

O container é exposto **somente em 127.0.0.1:3030** na VPS. Use proxy reverso HTTPS e autenticação adicional ou uma rede privada (como Tailscale) para acessá-lo remotamente. Não abra a porta 3030 publicamente.

## Segurança e dados

- Nunca publique `.env`, banco de dados, tokens, cookies OAuth ou arquivos de sessão no GitHub.
- Os e-mails reais são armazenados no banco privado, não no repositório.
- O painel exige `ADMIN_TOKEN` para leitura/cadastro, e coletores usam um `INGEST_TOKEN` separado.
- O token administrador fica apenas na memória da aba do navegador.
- A leitura de limites deverá ser feita por mecanismos permitidos por cada provedor, preferencialmente em coletores locais onde o usuário já esteja autenticado.
- Não automatize login por senha, contorne 2FA, transfira sessões de navegador para VPS ou dependa silenciosamente de endpoints não documentados.
- Este MVP usa SQLite persistente em volume Docker; migração para PostgreSQL fica para uma fase posterior.

## Adicionar uma conta

Use o formulário do dashboard ou:

```bash
curl -X POST http://127.0.0.1:3030/api/accounts \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"provider":"claude","email":"conta@example.com","label":"Claude 01","plan":"Pro","monthly_brl":110}'
```

A resposta contém o `id` (UUID) da conta.

## Enviar indicadores

Este endpoint recebe uma leitura de um futuro coletor local. Os números são **percentuais utilizados**, não disponíveis:

```bash
curl -X POST http://127.0.0.1:3030/api/readings \
 -H "Authorization: Bearer $INGEST_TOKEN" \
 -H 'Content-Type: application/json' \
 -d '{"account_id":"UUID_DA_CONTA","status":"ok","source":"manual-test","session_used":15,"weekly_used":75,"session_reset":"2026-12-02T15:00:00-03:00","weekly_reset":"2026-12-05T10:00:00-03:00"}'
```

Os campos `session_used` e `weekly_used` são opcionais (podem ser `null`). O sistema não deve inventar números quando o provedor não informar uma janela.

## Webhook n8n / WhatsApp

Defina `WEBHOOK_URL` e, opcionalmente, `WEBHOOK_TOKEN` no `.env`. Quando uma leitura indicar consumo >= 80% da janela, o servidor envia um evento JSON ao seu webhook n8n, com e-mail, provedor, percentual disponível, janela e horário de renovação. A API do WhatsApp será configurada **no n8n**, com autenticação privada e autorização do destinatário.

**Limitação:** é um webhook inicial, ainda sem fila durável, política completa de retentativas nem entrega confirmada. Notificações de renovação, falha de coleta e resumos diários serão implementadas posteriormente.

## Próximas tarefas

1. Validar a coleta real de Claude Code, Codex e OpenRouter com os mecanismos autorizados.
2. Criar coletores locais independentes, vinculados ao e-mail correto, que transmitam somente os indicadores.
3. Testar o uso simultâneo de cinco contas, renovação, rate limiting, autenticação e falhas.
4. Persistir histórico avançado, custos, alertas e registros de entrega.
5. Integrar n8n à Meta Cloud API e testar notificações.
6. Revisar segurança, testes automatizados e proxy HTTPS antes do deploy.

Licença: MIT. Código desenvolvido neste repositório; repositórios externos usados somente como referências técnicas até verificar licença e compatibilidade.
