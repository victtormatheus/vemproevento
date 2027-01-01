# VemProEvento — hospedagem grátis no Render

Site de ingressos completo: vitrine, página do evento, compra no Pix
direto na página (QR Code + copia-e-cola, paga de qualquer banco, sem
sair do site) ou no cartão (tela segura do Mercado Pago), ingresso com
QR Code, conta de organizador, criar evento, painel de vendas (taxa
10%) e check-in na portaria.
Evento de teste de R$ 1,00 já vem criado (ingresso pago precisa ser R$ 1,00 ou mais, ou 0 = grátis). O QR do Pix vale 30 minutos; vencido, a página do pedido gera outro. Ingresso só libera com pagamento aprovado.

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
   - `DATABASE_URL` = a connection string do Postgres grátis do Neon
     (passo a passo na seção "Banco de dados que não zera" abaixo).
     **Sem isso os dados zeram a cada deploy.** Só no painel do Render,
     nunca no código nem no chat — ela contém a senha do banco.
   - `APP_URL` = depois do primeiro deploy, o endereço que o Render der
     (ex.: `https://vemproevento.onrender.com`). Sem isso o retorno do
     pagamento pode falhar.
   - E-mail do ingresso (opcional, pode deixar pra depois):
     `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
     de um provedor de e-mail. Sem SMTP, o ingresso aparece na tela do
     comprador com QR Code, mas não vai por e-mail.
6. **Deploy** e espera ficar verde. Abre o endereço, compra o evento de
   teste de R$ 1,00 no Pix e confere: pagou → ingresso com QR liberou.
   - **QR do Pix não gerou?** Quase sempre é a conta: precisa de uma
     **chave Pix cadastrada** na conta vendedora do Mercado Pago
     (app do Mercado Pago → Pix → cadastrar chave). Cadastra e tenta de
     novo pelo botão "Gerar o Pix de novo" na página do pedido.
   - Compra de teste: faz como **outro comprador** (outro e-mail/banco,
     sem pagar pra si mesmo da conta que recebe).

## Pra não dormir

O plano grátis dorme após 15 min sem visita (primeiro acesso demora ~1 min
pra acordar). Solução: um ping periódico em `https://SEU-ENDERECO/ping`
a cada 10 minutos (o Mestre faz isso, ou um serviço grátis tipo
UptimeRobot). Atenção: são 750h grátis/mês; acordado o mês inteiro usa
~744h — cabe, mas no limite.

## Banco de dados que não zera (Neon grátis, uma vez só, ~5 min)

O disco do Render grátis é efêmero: sem banco externo, contas/eventos/vendas
zeram a cada deploy. A solução grátis é o **Neon** (Postgres serverless,
plano free permanente, sem cartão; o banco "dorme" sem uso e acorda sozinho
na primeira visita — os dados ficam).

1. Entra em **neon.tech** → **Sign up** (pode entrar com o GitHub).
2. **New Project** (ou "Create project"): nome `vemproevento`, região a mais
   perto do Render (ex.: US East), resto no padrão → **Create Project**.
3. Na tela do projeto, clica em **Connect** e copia a **connection string**
   (começa com `postgresql://...` e termina com `sslmode=require`; a versão
   com `-pooler` no endereço é a ideal).
4. No **Render**: serviço `vemproevento` → **Environment** → **Add
   Environment Variable**: chave `DATABASE_URL`, valor = a connection string
   copiada → **Save, rebuild, and deploy**.
5. Pronto: no próximo deploy o site cria as tabelas sozinho no Neon e os
   dados param de zerar. A connection string é segredo (tem a senha do
   banco): cola só no Render, nunca no código nem no chat.

Sem `DATABASE_URL`, o site roda com SQLite local — serve pra testar no
computador, mas no Render os dados zeram em deploy/reinício.

Outros avisos:
- Repasse ao organizador: manual via Pix em até 2 dias úteis após o
  evento (o painel mostra bruto, taxa de 10% e repasse). Sem split
  automático do Mercado Pago nesta versão.

## Rodar local (pra testar)

```
npm install
MP_ACCESS_TOKEN=APP_USR-... npm start   # token opcional; sem ele, só evento grátis
```

Abre http://localhost:3000
