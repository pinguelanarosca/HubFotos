# HubFotos (Hub de Mídia)

Aplicativo pessoal local em português do Brasil para reunir fotos e vídeos de até **9 contas Google** usando:

1. **Google Drive API v3 (somente leitura)** com Google OAuth 2.0 oficial (uma autorização por conta, seletor de contas, PKCE + `state`/`nonce`, identificação por `sub`).
2. **Importação local em fluxo do Google Takeout** (pastas extraídas ou arquivos `.zip`) vinculando cada lote a uma das 9 contas, sem usar a Photos Library API para listar bibliotecas nem enviar mídias para serviços externos.
3. **Atualização segura integrada ("Atualizar aplicativo")** consultando o commit mais recente de `main` em `https://github.com/pinguelanarosca/HubFotos`, realizando download e build em área separada, trocando a versão ativa com reinício automático por atualizador independente, verificação de saúde e *rollback* automático em caso de falha.

---

## Pré-requisitos no Ubuntu

- **Node.js 22.14+** (usa `node:sqlite` nativo e TypeScript nativo, sem compilar addons C++).
- **npm**, **git** e **`ffmpeg` / `ffprobe`** (`sudo apt install ffmpeg` no Ubuntu para decodificar imagens e extrair quadros de vídeos localmente).
- Navegador moderno local (Chromium/Chrome ou Firefox).

---

## Porta padrão local (`42020`) e callback do Google Cloud

O aplicativo usa **`http://localhost:42020`** (`HOST=127.0.0.1`, `PORT=42020`) como endereço padrão, acessível **apenas no computador local**.
Se a porta `42020` já estiver ocupada por outro processo, o servidor encerrará com erro explícito (`EADDRINUSE`) e **nunca** escolherá outra porta silenciosamente.

### Configuração do Google Cloud Console (9 contas testadoras)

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
   - **URIs de redirecionamento autorizados** — cadastre **exatamente**:
     ```
     http://localhost:42020/oauth/google/callback
     ```
     *(Se também testar no preview do AI Studio, cadastre adicionalmente `<APP_URL>/oauth/google/callback` exibido na aba **Configuração e Aceite**).*
5. Copie o **Client ID** e o **Client Secret** gerados.

---

## Instalação e execução no Ubuntu (sem `sudo`)

1. Clone o repositório oficial (necessário para habilitar a atualização automática via Git):
   ```bash
   git clone https://github.com/pinguelanarosca/HubFotos.git
   cd HubFotos
   ```
2. Copie `.env.example` para `.env` e preencha suas credenciais:
   ```bash
   cp .env.example .env
   ```
   ```env
   APP_URL="http://localhost:42020"
   HOST="127.0.0.1"
   PORT="42020"
   GOOGLE_CLIENT_ID="seu-client-id.apps.googleusercontent.com"
   GOOGLE_CLIENT_SECRET="seu-client-secret"
   GOOGLE_REDIRECT_URI="http://localhost:42020/oauth/google/callback"
   HUB_DB_PATH="./data/hub-midia.sqlite"
   ```
3. Instale dependências, baixe o modelo local de detecção de nudez e gere o build inicial:
   ```bash
   npm install
   npm run download-model
   npm run build
   ```
   *(O comando `npm run download-model` baixa e valida por SHA-256 o modelo **`NudeNet 320n`** — `nudenet-3.4.2 / 320n.onnx`, licença **MIT**, origem `notAI-tech/NudeNet` via PyPI — para `./models/nudenet-320n.onnx`, executando inferência 100% local em CPU via `onnxruntime-node`, sem enviar mídia para Gemini, OpenAI ou qualquer API externa).*
4. Inicie manualmente **ou** instale como serviço de usuário (`systemd --user`, sem `sudo`):
   - **Execução direta:** `npm start` e abra `http://localhost:42020`.
   - **Serviço em segundo plano sem `sudo`:**
     ```bash
     bash scripts/install-ubuntu-service.sh
     ```
     Isso instala `~/.config/systemd/user/hubfotos.service` ligado apenas em `127.0.0.1:42020`. Para acompanhar logs: `journalctl --user -u hubfotos.service -f`.

---

## Atualização pelo botão “Atualizar aplicativo”

Ao clicar em **Atualizar aplicativo** na interface:
1. O backend consulta o último commit de `main` em `https://github.com/pinguelanarosca/HubFotos` e compara com a versão instalada.
2. Se for o mesmo commit, exibe **“Você já está na versão mais recente”** sem reiniciar o serviço.
3. Impede atualizações simultâneas com trava em disco (`.hubfotos/update.lock`).
4. Verifica alterações locais (`git status` e divergência de histórico); se houver conflito, interrompe e informa os arquivos sem sobrescrever nada.
5. Em área separada (`.hubfotos/staging/`), baixa o commit exato, instala dependências e gera o build.
6. Um atualizador independente (`.hubfotos/runner/apply-update.mjs`), que sobrevive ao reinício, troca apenas o código da aplicação (preservando `.env`, `data/` com o SQLite de contas/tokens/índices/mídias e `models/` com o modelo local), reinicia o serviço automaticamente (via `systemctl --user` ou processo destacado) e valida `/api/health` garantindo que o commit esperado subiu saudável.
7. Se qualquer etapa após a troca falhar, restaura automaticamente a versão anterior e exibe o erro real na tela.

---

## Testes automatizados isolados

Os testes usam `node:test` com bancos SQLite em memória/temporários e repositórios Git locais em `/tmp`, sem alterar os dados reais do usuário:

```bash
npm test
```

---

## Situação da entrega (separação transparente)

- **Implementado**:
  - Fluxo Google OAuth 2.0 oficial (PKCE + `state`/`nonce`, callback `/oauth/google/callback`, até 9 contas isoladas, estados distintos, reconexão e desconexão por conta).
  - Drive API v3 somente leitura com paginação, seleção de pastas e respeito a `capabilities.canDownload`.
  - Importação local em fluxo de Google Takeout (`yauzl`), proteção Zip-Slip/Zip-Bomb, JSON auxiliar inequívoco e reimportação idempotente.
  - Galeria sem mocks, filtros combináveis, etiquetas/pessoas manuais, detecção automática local de nudez (`NudeNet 320n` em CPU + `ffmpeg`, com lote pausável/cancelável/retomável e proteção à revisão manual) e download individual/ZIP em fluxo com cancelamento e relatório de falhas.
  - Porta local padrão `42020` (`127.0.0.1`), falha explícita se ocupada, serviço `systemd --user` sem `sudo` e atualizador automático com área de build separada, verificação de saúde e *rollback*.
- **Limitações transparentes do detector local**:
  - Um detector de nudez (`NudeNet 320n`, licença MIT) não cobre todo tipo de conteúdo adulto e, em vídeos, a amostragem de quadros pode deixar passar cenas muito curtas (há opção de **Reanálise mais densa em vídeos**).
  - Apenas sinaliza no banco local: nunca oculta, desfoca, move ou exclui arquivos.
- **Testado (em ambiente isolado)**:
  - Regras SQLite, PKCE/`state`, query/paginação Drive simulada, importação Takeout ZIP, download ZIP com colisões/falhas, recusa estrita de porta ocupada, inferência real ONNX + `ffmpeg` no Ubuntu (foto, vídeo e falha) com preservação da revisão manual e fluxo completo de atualização (já atualizado, conflito local, concorrência, atualização com reinício e verificação de commit, falha de build e falha pós-troca com *rollback* automático e preservação de contas/tokens/SQLite/mídia).
- **Pendente de configuração / homologação real**:
  - Inserção das suas credenciais reais do Google Cloud com o callback `http://localhost:42020/oauth/google/callback` e registro das até 9 contas como *Test users*.
  - Homologação real com ao menos 2 contas Google conectadas no Ubuntu.
  - Agrupamento facial local (permanece apenas com rótulos manuais de pessoas; nenhuma biometria é enviada pela internet).
