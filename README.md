# VemProEvento — hospedagem grátis no Render

Site de ingressos completo: vitrine, página do evento, compra no Pix/cartão
(Mercado Pago Checkout Pro), ingresso com QR Code, conta de organizador,
criar evento, painel de vendas (taxa 10%) e check-in na portaria.
Evento de teste de R$ 0,50 já vem criado.

## O que o dono precisa fazer (uma vez só, ~15 min)

1. **Criar conta grátis no GitHub** (github.com) — se já tiver, pula.
2. **Criar um repositório** chamado `vemproevento` e subir os arquivos desta
   pasta (botão "uploading an existing file" — arrasta tudo, menos
   `node_modules` e arquivos `.db`).
3. **Criar conta grátis no Render** (render.com) entrando com o GitHub.
   Não pede cartão no plano grátis.
4. No Render: **New → Blueprint** → escolhe o repositório `vemproevento`.
   Ele lê o `render.yaml` sozinho e cria o serviço grátis.
5. Quando pedir as variáveis de ambiente, cola:
   - `MP_ACCESS_TOKEN` = o Access Token de produção do Mercado Pago
     (começa com `APP_USR-`). **Só no painel do Render, nunca no código
     nem no chat.**
   - `APP_URL` = depois do primeiro deploy, o endereço que o Render der
     (ex.: `https://vemproevento.onrender.com`). Sem isso o retorno do
     pagamento pode falhar.
   - E-mail do ingresso (opcional, pode deixar pra depois):
     `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
     de um provedor de e-mail. Sem SMTP, o ingresso aparece na tela do
     comprador com QR Code, mas não vai por e-mail.
6. **Deploy** e espera ficar verde. Abre o endereço, compra o evento de
   teste de R$ 0,50 no Pix e confere: pagou → ingresso com QR liberou.

## Pra não dormir

O plano grátis dorme após 15 min sem visita (primeiro acesso demora ~1 min
pra acordar). Solução: um ping periódico em `https://SEU-ENDERECO/ping`
a cada 10 minutos (o Mestre faz isso, ou um serviço grátis tipo
UptimeRobot). Atenção: são 750h grátis/mês; acordado o mês inteiro usa
~744h — cabe, mas no limite.

## Avisos sinceros (banco de dados)

- Hoje usa **SQLite em arquivo**. No Render grátis o disco é **efêmero**:
  a cada deploy/reinício, contas/eventos/vendas podem zerar. Serve pra
  começar e fechar o primeiro cliente, **não** é definitivo.
- Antes de vender evento de verdade pra valer, migrar pra Postgres:
  Render free expira em 30 dias; o pago custa ~US$ 7/mês. Quando entrar
  o primeiro dinheiro, esse é o primeiro gasto.
- Repasse ao organizador: manual via Pix em até 2 dias úteis após o
  evento (o painel mostra bruto, taxa de 10% e repasse). Sem split
  automático do Mercado Pago nesta versão.

## Rodar local (pra testar)

```
npm install
MP_ACCESS_TOKEN=APP_USR-... npm start   # token opcional; sem ele, só evento grátis
```

Abre http://localhost:3000
