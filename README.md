# GOATSKINS

**Plataforma de sorteios de skins de Counter-Strike 2 com pagamento via Pix, em produção.**

🌐 **[goatskins.com.br](https://goatskins.com.br)** · 🇺🇸 [English version](README.en.md)

![Node.js](https://img.shields.io/badge/Node.js_22-339933?logo=nodedotjs&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=black)
![Testes](https://github.com/gabrielbelchiorr/Goatskins/actions/workflows/tests.yml/badge.svg)

| Página inicial | Sorteio |
| --- | --- |
| ![Página inicial](docs/img/home.png) | ![Página do sorteio](docs/img/desktop.png) |

| Celular | Sorteio no celular |
| --- | --- |
| <img src="docs/img/mobile.png" width="260" alt="Versão para celular"> | <img src="docs/img/mobile-sorteio.png" width="260" alt="Sorteio no celular"> |

## Sobre

Projeto que desenvolvi sozinho, da ideia ao deploy, e que opero em produção: back-end, front-end, banco de dados, integração de pagamento, segurança, testes e CI/CD.

- **Sorteios com Pix:** escolha de números, reserva temporária, QR code e copia e cola, com confirmação automática por webhook do Mercado Pago.
- **Sorteio verificável:** o servidor publica antes o hash SHA-256 de uma semente secreta e a revela depois, para qualquer pessoa conferir o resultado (commit-reveal).
- **Painel administrativo:** operação (receita, Pix pendentes, reembolsos, entregas), sorteios, predefinições, pedidos, usuários e papéis, logs de auditoria e aparência do site.
- **Contas:** verificação de e-mail, validação de celular brasileiro, recuperação de senha, notificações e exclusão com anonimização (LGPD).
- **Experiência:** visualizador 3D das skins, roleta animada, navegação mobile por barra inferior, indicadores de carregamento, de conexão lenta e de modo offline, skeleton loaders e acessibilidade.

## Destaques técnicos

- **Node.js 22 sem framework:** servidor HTTP, roteamento e validação próprios. Só 2 dependências de produção (`pg` e `qrcode-generator`), para reduzir a superfície de ataque.
- **PostgreSQL:** migrações versionadas com advisory lock, transações, SQL 100% parametrizado e controle de concorrência (12 pessoas disputando o mesmo número, só uma consegue).
- **Pagamentos à prova de fraude:** preço calculado só no servidor, webhook com assinatura HMAC, pedido conferido de novo na API do Mercado Pago e processamento idempotente.
- **Segurança:** MFA TOTP para administradores com segredo cifrado (AES-256-GCM), senhas com scrypt, CSP sem `unsafe-inline`, CSRF, proteção contra IDOR e mass assignment, validação de upload por assinatura do arquivo, limites de requisição persistidos e Cloudflare Turnstile.
- **Qualidade:** 356 testes automatizados (unitários, API com PostgreSQL real, navegador, concorrência e segurança), GitHub Actions e CodeQL a cada push, deploy contínuo no Render.

## O que aprendi

- **Dinheiro real muda tudo:** nunca confiar no que vem do navegador nem só na notificação do gateway; conferir na fonte e tornar cada operação idempotente.
- **Segurança é processo:** fiz uma auditoria defensiva de 14 vetores (IDOR, XSS, SQL injection, elevação de privilégio, OTP, upload) e transformei cada achado em teste de regressão.
- **Concorrência de verdade:** transações e travas no banco para que dois pagamentos nunca levem o mesmo número.
- **Menos dependências, mais controle:** construir o servidor sem framework me fez entender o que os frameworks escondem (cookies, CSRF, cabeçalhos, streaming do corpo).
- **Testes que protegem produção:** a suíte se recusa a rodar contra um banco que não seja descartável.
- **Produto é mais que código:** UX no celular com internet fraca, LGPD, alertas para a operação e um painel que mostra primeiro o que precisa de ação.

---

## Desenvolvimento

Requisitos: Node.js 22.13 ou superior e PostgreSQL.

1. Execute `npm ci`.
2. Copie `.env.example` para `.env` e configure os serviços.
3. Crie o administrador: `node --no-warnings server.js criar-admin email@exemplo.com SuaSenha123 "Seu Nome"`.
4. Execute `npm start` e abra `http://localhost:3000`.

As migrações rodam ao iniciar. Com `EMAIL_DRIVER=console`, os e-mails locais ficam em `data/emails.log`.

## Estrutura

```text
public/       páginas, estilos, imagens e JavaScript do navegador
src/          autenticação, sorteios, pagamentos e acesso ao banco
scripts/      backup, migração e verificações
tests/        testes automatizados e auxiliares
previews/     prévias locais de carregamento e roleta
docs/         configuração e operação
server.js     servidor HTTP e rotas
```

## Testes

- `npm run test:unit`: testes sem banco.
- `npm test`: suíte geral; testes que precisam de banco são ignorados quando ele não está configurado.
- `npm run test:ci`: suíte completa com `TEST_DATABASE_URL` apontando para um PostgreSQL local descartável chamado `goatskins_test`.
- `npm run test:security:rigorous`: suíte completa com bloqueio de rede externa dos processos Node, inventário de rotas, consulta de dependências e evidências em `validation/`.

Os testes de integração apagam as tabelas do banco de teste. Não use o banco de produção.

## Documentação

- [Configuração e publicação](docs/configuracao.md)
- [Arquitetura e mapa do repositório](docs/arquitetura.md)
- [Testes e ferramentas locais](docs/testes.md)
- [Segurança](docs/seguranca.md)
- [Operação de pagamentos](docs/pagamentos.md)
- [Visualização 3D e predefinições de sorteios](docs/skins-3d-predefinicoes.md)
- [Redesign premium: componentes, validação e capturas](docs/redesign-premium.md)
- [Refinamento visual atual: sidebar, banner e cards](docs/refinamento-visual.md)

Relatórios detalhados de auditoria, pentest e revisões ficam fora deste repositório público (ver `.gitignore`). Os guias acima descrevem a configuração e a operação atuais.

As prévias `previews/loading.html` e `previews/roleta.html` funcionam sem servidor. O simulador Pix roda com `node scripts/mp-preview-local.js` e não processa pagamentos reais.

## Banco de dados

`npm run backup` cria um backup com `pg_dump`. A verificação usa `pg_restore`; ambos precisam estar instalados. Mantenha as cópias fora do disco efêmero da hospedagem e teste a restauração em banco separado.

Para migrar uma base SQLite antiga para um PostgreSQL vazio, use `npm run migrar-sqlite -- caminho/goatskins.db`, com `DATABASE_URL` definido para o destino. A migração preserva dados e IDs, mas exige novo login.
