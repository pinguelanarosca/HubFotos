# Hub de Mídia

Aplicativo pessoal local em português do Brasil para reunir fotos e vídeos de até **9 contas Google** usando:

1. **Google Drive API v3 (somente leitura)** com Google OAuth 2.0 oficial (uma autorização por conta, seletor de contas, PKCE + `state`/`nonce`, identificação por `sub`).
2. **Importação local em fluxo do Google Takeout** (pastas extraídas ou arquivos `.zip`) vinculando cada lote a uma das 9 contas, sem usar a Photos Library API para listar bibliotecas nem enviar mídias para serviços externos.

---

## Pré-requisitos no Ubuntu

- **Node.js 22.14+** (testado com Node 22 LTS; usa `node:sqlite` nativo, sem necessidade de compilar addons C++).
- **npm** (incluso com o Node.js).
- Navegador moderno local (Chromium/Chrome ou Firefox).

---

## Configuração do Google Cloud Console (9 contas testadoras)

1. Acesse o [Google Cloud Console](https://console.cloud.google.com/) e crie um projeto pessoal.
2. Em **APIs e serviços > Biblioteca**, ative apenas a **Google Drive API**.
   - **Não** ative nem solicite escopos da Photos Library API para listar a biblioteca.
3. Em **Tela de permissão OAuth (OAuth consent screen)**:
   - Tipo de usuário: **External** (Externo).
   - Status de publicação: mantenha em **Testing** (Modo de teste).
   - Escopos: adicione `openid`, `email`, `profile` e:
     - `https://www.googleapis.com/auth/drive.readonly` (escopo restrito para listar toda a mídia acessível em modo somente leitura); ou
     - `https://www.googleapis.com/auth/drive.file` (somente arquivos selecionados, se preferir evitar escopo restrito).
   - **Usuários de teste (Test users)**: adicione os e-mails das **até 9 contas Google** que serão conectadas (limite do modo de teste: 100 usuários; tokens de atualização expiram após 7 dias enquanto o app estiver em *Testing*).
4. Em **Credenciais > Criar credenciais > ID do cliente OAuth**:
   - Tipo: **Aplicativo da Web**.
   - **URIs de redirecionamento autorizados**:
     - Para execução local no Ubuntu: `http://localhost:3000/auth/callback`
     - Se testar também no preview do AI Studio: adicione a URL `<APP_URL>/auth/callback` exibida na aba **Configuração e Aceite**.
5. Copie o **Client ID** e o **Client Secret** gerados.

---

## Variáveis de ambiente e execução local no Ubuntu

1. Copie `.env.example` para `.env`:
   ```bash
   cp .env.example .env
   ```
2. Preencha o `.env` (mantenha o arquivo fora de qualquer repositório público):
   ```env
   APP_URL="http://localhost:3000"
   HOST="127.0.0.1"
   PORT="3000"
   GOOGLE_CLIENT_ID="seu-client-id.apps.googleusercontent.com"
   GOOGLE_CLIENT_SECRET="seu-client-secret"
   GOOGLE_REDIRECT_URI="http://localhost:3000/auth/callback"
   HUB_DB_PATH="./data/hub-midia.sqlite"
   # Opcional: limite de pastas locais permitidas para importação do Takeout (separadas por :)
   HUB_LOCAL_IMPORT_ROOTS=""
   ```
3. Instale as dependências, compile o frontend e inicie apenas localmente:
   ```bash
   npm install
   npm run build
   npm start
   ```
   *(Para desenvolvimento: `npm run dev`)*
4. Acesse `http://localhost:3000`. Com `HOST="127.0.0.1"`, o aplicativo não é exposto à rede externa nem publicado na internet.

---

## Limites do preview do AI Studio vs Ubuntu local

- **Preview do AI Studio**: executa em contêiner efêmero atrás de proxy HTTPS (`APP_URL` dinâmica). O banco SQLite local e caminhos do disco no contêiner não substituem o armazenamento persistente do seu Ubuntu, e o OAuth só funcionará no preview se a URL `<APP_URL>/auth/callback` estiver cadastrada no Google Cloud Console.
- **Ubuntu local**: persistência real no arquivo `./data/hub-midia.sqlite`, leitura direta em fluxo das suas pastas/ZIPs do Google Takeout no SSD/HD sem cópias duplicadas e callback padrão `http://localhost:3000/auth/callback`.

---

## Testes automatizados isolados

Os testes usam `node:test` com bancos SQLite em memória e diretórios temporários em `/tmp`, sem tocar no índice de produção:

```bash
npm test
```

---

## Situação da entrega (separação transparente)

- **Implementado**:
  - Fluxo Google OAuth 2.0 oficial (PKCE + `state`/`nonce`), seletor de conta, identificação por `sub`, até 9 contas isoladas, estados distintos (`Conectada`, `Configuração ausente`, `Consentimento negado`, `Token expirado`, `Escopo insuficiente`, `Erro de sincronização`, `Somente Takeout`), reconexão e desconexão por conta.
  - Cliente Drive API v3 somente leitura com paginação (`nextPageToken`), seleção opcional de pastas, respeito a `capabilities.canDownload` e distinção explícita entre `drive.readonly` e `drive.file`.
  - Importação local em fluxo de pastas e ZIPs do Google Takeout (`yauzl`), proteção contra Zip-Slip e Zip-Bomb, leitura de JSON auxiliar apenas quando há correspondência inequívoca, recuperação de data e álbum, relatório de ignorados/sem metadados e reimportação idempotente.
  - Galeria sem dados fictícios ou placeholders, filtros combináveis, etiquetas manuais, rótulos manuais de pessoas, revisão manual de conteúdo adulto (que nunca oculta/desfoca/remove), limpeza de dados derivados locais, download individual e ZIP em fluxo (`archiver`) com cancelamento, tratamento de colisões e relatório de falhas.
- **Testado (em ambiente isolado)**:
  - Regras do SQLite (limite de 9 contas, promoção de conta local, desconexão isolada, filtros, limpeza de derivados).
  - PKCE/`state` de uso único e classificação de escopos/erros na validação do Drive.
  - Construção de queries e paginação simulada da Drive API v3 + `canDownload`.
  - Importação em fluxo de ZIP do Takeout (JSON inequívoco, ignorados, sem metadados, reimportação sem duplicidade e bloqueio de traversal).
  - Colisões de nomes no ZIP, cancelamento e relatório de falhas para arquivo ausente.
- **Pendente de configuração / homologação real**:
  - Inserção das suas credenciais reais do Google Cloud e registro das até 9 contas como *Test users*.
  - Execução do checklist de homologação (aba **Configuração e Aceite**) com pelo menos 2 contas Google reais no Ubuntu.
  - Classificação automática local de conteúdo adulto e agrupamento facial local (sinalizados como indisponíveis no app até instalação de modelo offline local validado; nenhuma mídia ou biometria é enviada à internet ou ao Gemini).
