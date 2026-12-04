# CattleVision Backend

API RESTful, camada de persistência e motor de visão computacional da plataforma **CattleVision**, responsável pela gestão do rebanho, autenticação JWT, armazenamento de mídias, **IA de identificação/enquadramento (`identifier.onnx`)** e **IA de avaliação do Índice de Condição Corporal — ICS (`ics_yolo26m.onnx`)**.

> **Diferença entre CattleVision e CattleCapture**
>
> | Aspecto | **CattleVision** (`cattle-vision-backend` + `cattle-vision-frontend`) | **CattleCapture** (`cattle-capture`) |
> |---|---|---|
> | **Finalidade principal** | **Avaliação zootécnica completa com escore corporal (ICS)** | **Captura padronizada e curadoria de dataset zootécnico** |
> | **IA de Enquadramento (`identifier.onnx` + guardas)** | **Sim** (servidor ONNX + modelos expostos para Edge AI) | **Sim** (servidor ONNX + modelos expostos para Edge AI) |
> | **IA de Avaliação de ICS (`YOLO26m` / Escala 1,0–5,0)** | **Sim** (`ics_yolo26m.onnx` via `onnxruntime-node` + fila persistente `IcsJob`) | **Não possui** (intencionalmente ausente) |
> | **Prontuário, Saúde, GPS, Guarda Compartilhada & Exportação ZIP** | **Sim** | **Sim** |

---

## 1. Descrição Geral do Sistema

### Objetivo do Software
Centralizar a regra de negócio, a persistência em banco relacional e a inferência de visão computacional do **CattleVision**, permitindo que operadores em campo registrem bovinos (inclusive via leitor RFID BLE), validem o enquadramento anatômico da garupa e obtenham o **Índice de Condição Corporal (ICS)** e a recomendação de aptidão para abate.

### Principais Funcionalidades
- Autenticação JWT desacoplada e auto-provisionamento de administrador.
- Gestão completa do rebanho, identificação por brinco/RFID (`POST /api/animals/rfid-scan`), guarda compartilhada entre colaboradores e transferência de posse.
- Prontuário sanitário e georreferenciado (vacinas, doenças, histórico de piquetes/GPS e observações).
- Armazenamento híbrido de fotos (Vercel Private Blob ou fallback em Data URI no PostgreSQL) com redimensionamento via `sharp`, entrega WebP e cache `ETag`.
- **Pipeline de Visão Computacional (4 modelos ONNX — 2 próprios + 2 pré-treinados externos):**
  - `identifier.onnx` (`9,64 MiB`, entrada `512×512`): **Treinado pela equipe (YOLOv8 customizado)** — detecta a garupa/traseira bovina e gera o score de enquadramento (`0–100%`).
  - `ics_yolo26m.onnx` (`77,88 MiB`, entrada `640×640`): **Treinado pela equipe (YOLO26m customizado a partir de `YOLO26_VACAS_MEDIO.pt`)** — classifica o ICS em 5 classes (`3.25`, `3.5`, `3.75`, `4.0`, `4.25`) exclusivamente no backend.
  - `yolo11n.onnx` (`10,22 MiB`, entrada `640×640`): **Pré-treinado oficial Ultralytics YOLO11n (COCO 80 classes)** — guarda semântico que valida presença de bovino (`cow`) e rejeita pessoas/objetos fora do escopo.
  - `version-RFB-320.onnx` (`1,21 MiB`, entrada `320×240`): **Pré-treinado externo open-source (UltraFace / RFB-320)** — guarda semântico de rostos humanos.
- Fila persistente `IcsJob` no PostgreSQL com bloqueio atômico (`FOR UPDATE SKIP LOCKED`) e sinalização explícita (`aiAvailable: false`, `"A IA de avaliação de ICS ainda não está disponível neste servidor."`) caso `ics_yolo26m.onnx` não esteja disponível nem localmente nem na nuvem.
- Painel administrativo com curadoria, regeração em lote de ICS e exportação ZIP do dataset (`metadata.csv`, `manifest.json` e imagens).

### Arquitetura Geral
Arquitetura **modular RESTful desacoplada** (**NestJS + Express + Prisma ORM**), operando tanto em servidor HTTP contínuo (`src/main.ts` — Node/Docker) quanto em função Serverless (`api/index.ts` — Vercel).

### Diagrama de Arquitetura

```mermaid
flowchart LR
  FE["CattleVision Frontend / Cliente HTTP<br/>(/api/* + JWT Bearer)"] --> API["NestJS + Express<br/>(src/app.factory.ts)"]
  API --> MOD_AUTH["AuthModule<br/>(JWT / Bcrypt)"]
  API --> MOD_ANIMAL["AnimalsModule<br/>(Rebanho, Custódia, Saúde, GPS)"]
  API --> MOD_PHOTO["PhotosModule<br/>(Upload, Resize Sharp, Score)"]
  API --> MOD_ICS["VisionModule / IcsQueue<br/>(Fila IcsJob PostgreSQL)"]
  API --> MOD_ADMIN["AdminModule<br/>(ZIP Export, Usuários, Lote)"]

  MOD_PHOTO --> AI_FRAME["onnxruntime-node<br/>identifier.onnx + yolo11n + RFB-320"]
  MOD_ICS --> AI_ICS["onnxruntime-node<br/>ics_yolo26m.onnx"]
  MOD_PHOTO --> BLOB["Vercel Private Blob<br/>(ou Data URI no Banco)"]
  AI_ICS -. "Download sob demanda<br/>para /tmp (Vercel)" .-> BLOB
  MOD_AUTH --> DB[("PostgreSQL 16<br/>Prisma ORM")]
  MOD_ANIMAL --> DB
  MOD_PHOTO --> DB
  MOD_ICS --> DB
  MOD_ADMIN --> DB
```

---

## 2. Ambiente de Desenvolvimento

- **Sistema Operacional:** Windows (desenvolvimento local) e Linux Debian `node:22-slim` / Vercel Serverless `gru1` (produção).
- **Compiladores / Runtimes:** Node.js `v22.12.0` (`npm 11.2.0`), TypeScript `^5` (`5.9.3`), Python `3.13` / Google Colab (exportação ONNX).
- **Ferramentas Adicionais:** Visual Studio Code, Git, Docker / Docker Compose (`postgres:16-alpine`), Vercel CLI (`68.2.0`), Husky.

---

## 3. Dependências

Extraídas de [`package.json`](package.json):

- **Runtime e Frameworks:** `@nestjs/core` `^10.4.22`, `@nestjs/common` `^10.4.22`, `@nestjs/platform-express` `^10.4.22`, `express` `^4.22.3`, `reflect-metadata` `^0.2.2`, `rxjs` `^7.8.2`
- **ORM e Banco de Dados:** `prisma` `^5.22.0`, `@prisma/client` `^5.22.0`
- **Visão Computacional e Mídia:** `onnxruntime-node` `^1.30.0`, `sharp` `^0.35.5`, `@vercel/blob` `^2.8.0`, `multer` `^1.4.5-lts.2`, `adm-zip` `^0.6.1`
- **Autenticação, Validação e Telemetria:** `jsonwebtoken` `^9.0.2`, `bcryptjs` `^3.0.3`, `class-validator` `^0.14.4`, `class-transformer` `^0.5.1`, `@vercel/analytics` `^2.0.1`
- **Desenvolvimento (`devDependencies`):** `@nestjs/cli` `^10.4.9`, `typescript` `^5`, `husky` `^9.1.7`, `@types/node` `^20`, `@types/express` `^4.17.25`, `@types/jsonwebtoken` `^9.0.7`, `@types/bcryptjs` `^2.4.6`, `@types/multer` `^1.4.13`, `@types/adm-zip` `^0.5.5`

---

## 4. Instalação e Configuração das Variáveis de Ambiente

### Pré-requisitos
- Node.js `20+` (recomendado `22+`), `npm` e PostgreSQL `16+` (local ou via Docker).

### Passo a Passo de Instalação

```bash
cd cattle-vision-backend
npm install
cp .env.example .env      # No PowerShell: Copy-Item .env.example .env
```

### Variáveis de Ambiente (`.env`)

Baseado em [`.env.example`](.env.example):

| Variável | Obrigatória | Padrão / Exemplo | Descrição |
|---|---|---|---|
| `PORT` | Não | `3001` | Porta HTTP do servidor NestJS |
| `CORS_ORIGIN` | Não | `*` | `*` ou lista separada por vírgula com origens permitidas |
| `AUTH_SECRET` | **Sim** | string >= 32 chars | Chave secreta usada na assinatura/validação de tokens JWT |
| `ADMIN_EMAIL` | **Sim** | `admin@cattlecapture.com` | E-mail do administrador padrão |
| `ADMIN_PASSWORD` | **Sim** | senha forte em produção | Senha do administrador padrão |
| `ADMIN_NAME` | Não | `Administrador CattleVision` | Nome exibido do usuário administrador |
| `DATA_POSTGRES_PRISMA_URL` | **Sim (Local/Vercel)** | `postgresql://...?schema=public` | String de conexão PostgreSQL (com pooler em produção Vercel; no Docker é resolvida para `@postgres:5432`) |
| `DATA_POSTGRES_URL_NON_POOLING` | **Sim (Local/Vercel)** | `postgresql://...?schema=public` | Conexão PostgreSQL direta para `prisma migrate` |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | Não | `postgres` / `postgres` / `cattle_vision` | Credenciais do banco PostgreSQL dentro do Docker Compose (`postgres:5432`, volume `postgres_data`) |
| `DATABASE_URL` | Opcional | igual à `DATA_POSTGRES_PRISMA_URL` | Alias aceito por `scripts/with-env.js` e `src/config/env.ts` |
| `STORAGE_MODE` | Não | `local` (Docker) | Com `local`, salva fotos em `/app/storage/uploads` (volume Docker `backend_storage`), ignorando Vercel Blob |
| `BLOB_READ_WRITE_TOKEN` | Recomendada (Vercel) | token Vercel Blob | Na Vercel, habilita storage no Private Blob e download de `ics_yolo26m.onnx` |
| `BLOB_STORE_ID` | Não | `store_...` | ID da store quando usando OIDC da Vercel |
| `ICS_MODEL_PATH` | Não | `/app/models/ics_yolo26m.onnx` | Caminho explícito local do ONNX de ICS (opcional; `./models/ics_yolo26m.onnx` é detectado automaticamente) |
| `ICS_MODEL_URL` | Não | URL HTTPS do `.onnx` | URL direta opcional para download do modelo ICS |
| `ICS_SERVICE_URL` | Não | `http://ics-worker:8000` | Microserviço HTTP externo opcional (`POST /evaluate`) |
| `ICS_API_TOKEN` | Não | token bearer | Token de autorização para `ICS_SERVICE_URL` |
| `AI_INFERENCE_MAX_DIM` | Não | `640` | Dimensão máxima da inferência auxiliar |

---

## 5. Configuração Local e Banco de Dados

### Banco de Dados (Docker rápido para desenvolvimento)
```bash
# Subir PostgreSQL local via Docker Compose do repositório
cd cattle-vision-backend
docker compose up -d postgres
```

### Migrações, Seed e Execução Local
```bash
npx prisma generate
npx prisma migrate deploy     # Aplica migrações versionadas em prisma/migrations/
npm run seed                  # Provisiona admin do .env e calibrações iniciais
npm run dev                   # Inicia servidor em http://localhost:3001
```

---

## 6. Colocando em Produção

### Opção A: Produção via Docker (Independente)

> No [`docker-compose.yml`](docker-compose.yml), tanto o **PostgreSQL** (`postgres:16-alpine` no host interno `postgres:5432`) quanto os arquivos de **fotos e backups** rodam em **volumes gerenciados pelo Docker** (`postgres_data`, `backend_storage:/app/storage` e `backend_backups:/app/backups`). Mesmo que o `.env` local contenha `localhost:5432` para desenvolvimento fora do container, o Compose aponta automaticamente para `@postgres:5432` (a menos que você defina `DOCKER_DATABASE_URL`).

1. **Disponibilizar `ics_yolo26m.onnx` localmente (fora do Git):**
   - O arquivo (`77,88 MiB`) fica hospedado na [Release `ics-yolo26m-v1`](https://github.com/Cattle-Vision/cattle-vision-backend/releases/tag/ics-yolo26m-v1) do repositório (ver detalhes em [`models/COMO_BAIXAR_ICS_ONNX.txt`](models/COMO_BAIXAR_ICS_ONNX.txt)).
   - Baixe e salve em `cattle-vision-backend/models/ics_yolo26m.onnx` (ignorado no `.gitignore` e `.vercelignore`, mas copiado para `/app/models/ics_yolo26m.onnx` no Docker):
     ```bash
     curl -L -o models/ics_yolo26m.onnx "https://github.com/Cattle-Vision/cattle-vision-backend/releases/download/ics-yolo26m-v1/ics_yolo26m.onnx"
     ```
   - *(Se não houver arquivo local nem `BLOB_READ_WRITE_TOKEN`/`ICS_MODEL_URL`, o container inicia normalmente e informa que a IA de ICS ainda não está disponível.)*
2. **Criar e configurar o `.env` para Docker** (`cp .env.example .env` ou `Copy-Item .env.example .env` no PowerShell):
   ```env
   PORT="3001"
   CORS_ORIGIN="*"
   AUTH_SECRET="sua-chave-secreta-jwt-com-32-ou-mais-caracteres"
   ADMIN_EMAIL="admin@cattlecapture.com"
   ADMIN_PASSWORD="sua-senha-admin-forte"
   ADMIN_NAME="Administrador CattleVision"

   POSTGRES_USER="postgres"
   POSTGRES_PASSWORD="sua-senha-postgres"
   POSTGRES_DB="cattle_vision"

   STORAGE_MODE="local"
   BLOB_STORE_ID=""
   BLOB_READ_WRITE_TOKEN=""
   ```
   *(Não é necessário alterar `DATA_POSTGRES_PRISMA_URL` para rodar no Docker — o Compose já monta automaticamente `@postgres:5432` usando `POSTGRES_*`.)*
3. **Subir os containers:**
   ```bash
   cd cattle-vision-backend
   docker compose up -d --build
   ```
   O entrypoint (`scripts/safe-start.js`) aguarda o `postgres` saudável, executa snapshot preventivo no volume `backend_backups` (`/app/backups`), aplica `npx prisma migrate deploy` e inicia `node dist/main.js` na porta `3001`.
4. **Validar e URLs do serviço:**
   - API base (Docker/local): `http://localhost:3001` (ou `http://IP_DO_SERVIDOR:3001`)
   - Healthcheck: `http://localhost:3001/api/health`
   - Status da IA de ICS: `http://localhost:3001/api/ics`
   - Banco PostgreSQL: interno no Docker em `postgres:5432` (exposto no host em `localhost:5432`)

### Opção B: Produção via Vercel (Serverless)

> O [`vercel.json`](vercel.json) já está configurado para região `gru1`, entrypoint `api/index.ts` e `maxDuration: 60s`. O arquivo `models/ics_yolo26m.onnx` é excluído pelo [`.vercelignore`](.vercelignore) para manter a função abaixo de `250 MB` e é baixado sob demanda para `/tmp/ics_yolo26m.onnx`.

1. **Banco PostgreSQL gerenciado:** Crie a instância (Neon / Supabase / Vercel Postgres) e configure `DATA_POSTGRES_PRISMA_URL` e `DATA_POSTGRES_URL_NON_POOLING`.
2. **Vercel Private Blob:** Crie uma Blob Store **Private**, copie `BLOB_READ_WRITE_TOKEN` e `BLOB_STORE_ID` e envie o arquivo `ics_yolo26m.onnx` para o caminho `models/ics_yolo26m.onnx` na store.
3. **Aplicar schema e seed no banco de produção:**
   ```bash
   cd cattle-vision-backend
   npx prisma migrate deploy
   npm run seed
   ```
4. **Configurar as Environment Variables no painel da Vercel** (`AUTH_SECRET`, `ADMIN_*`, `CORS_ORIGIN`, `DATA_POSTGRES_*`, `BLOB_*`).
5. **Deploy manual:**
   ```bash
   npx vercel link         # primeira vez
   npx vercel --prod
   ```
   URLs em produção (exemplo do projeto): `https://cattle-vision-backend.vercel.app` (`/api/health`, `/api/ics`). Configure essa mesma URL em `INTERNAL_API_URL` / `NEXT_PUBLIC_API_URL` no `cattle-vision-frontend`.

---

## 7. Estrutura do Código

```text
cattle-vision-backend/
├── api/index.ts                        # Adaptador Serverless da Vercel
├── models/                             # Modelos ONNX server-side (yolo11n, version-RFB-320, ics_yolo26m)
├── identifier.onnx                     # Modelo YOLO de enquadramento anatômico
├── prisma/
│   ├── schema.prisma                   # Modelos User, Animal, Photo, IcsJob, Saúde e Custódia
│   ├── migrations/                     # Migrações SQL versionadas PostgreSQL
│   └── seed.ts                         # Provisionamento de admin e calibração
├── scripts/
│   ├── safe-start.js                   # Boot seguro Docker/local (backup + migrate deploy + start)
│   ├── db-backup.js                    # Snapshot JSON preventivo em ./backups/
│   ├── check-migrations.js             # Verificação de integridade de migrações Prisma
│   └── with-env.js                     # Loader de .env e aliases PostgreSQL
└── src/
    ├── main.ts / app.factory.ts        # Bootstrap NestJS/Express, CORS, prefixo /api e ValidationPipe
    ├── config/env.ts                   # Resolução de variáveis de ambiente e URLs de banco
    ├── prisma/                         # PrismaModule e PrismaService
    ├── common/                         # Filtros globais de exceção, analytics e utilitários
    └── modules/
        ├── auth/                       # Login, cadastro, perfil JWT e guards (JwtAuthGuard / AdminGuard)
        ├── animals/                    # CRUD de animais, RFID scan, custódia, vacinas, doenças, GPS e observações
        ├── photos/                     # Upload, score ao vivo, entrega redimensionada/WebP e recalibração
        ├── vision/                     # AiVisionService (ONNX), IcsService, IcsQueueService e StorageService
        ├── admin/                      # Gestão de usuários, regeração em lote de ICS e exportação ZIP
        └── health/                     # Endpoints GET / e GET /api/health
```

---

## 8. Interface

Este repositório corresponde exclusivamente à **API RESTful headless**, consumida pelo [`cattle-vision-frontend`](https://github.com/Cattle-Vision/cattle-vision-frontend). Ao acessar `GET /`, é exibida uma página HTML resumida com status do serviço e lista de rotas.

---

## 9. APIs

Todas as rotas da API utilizam prefixo `/api`. Rotas protegidas exigem cabeçalho `Authorization: Bearer <token>`.

| Método | URL | Descrição |
|---|---|---|
| `GET` | `/api/health` | Status e ambiente do servidor |
| `POST` | `/api/auth/login` · `/api/auth/register` | Autenticação e cadastro JWT |
| `GET` / `PATCH` | `/api/auth/me` | Consulta e edição do perfil |
| `GET` / `POST` | `/api/animals` | Lista rebanho (`?summary=1`, `?tag=`) ou cadastra animal |
| `POST` | `/api/animals/rfid-scan` | Busca por tag RFID e ingresso automático na guarda compartilhada |
| `GET` / `PATCH` / `DELETE` | `/api/animals/:id` | Detalha, atualiza ou exclui um animal |
| `POST` / `DELETE` | `/api/animals/:id/collaborators` (`/:userId`) · `transfer-ownership` | Guarda compartilhada e transferência de posse |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/animals/:id/vaccines` · `diseases` · `locations` · `observations` | Registros sanitários, histórico de movimentação GPS e observações |
| `GET` | `/api/photos/:id` | Entrega da imagem com redimensionamento (`?w=`) e negociação WebP/ETag |
| `POST` | `/api/photos/score` | Avaliação instantânea de enquadramento (`?mode=live`) |
| `POST` / `DELETE` | `/api/photos/upload` · `/api/photos/:id` | Upload multipart (cria job na fila `IcsJob` quando IA ICS ativa) e remoção |
| `GET` / `POST` | `/api/ics` · `/api/ics/queue/photo/:photoId` · `animal/:animalId` · `status` · `process` | Status da IA de ICS, enfileiramento e processamento da fila |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/admin/stats` · `animals` · `users` · `recalibrate` · `ics/regenerate` · `export` | Curadoria administrativa e exportação ZIP/CSV |

**Exemplo de Requisição e Resposta (`POST /api/ics/queue/process`):**

Requisição:
```http
POST /api/ics/queue/process
Authorization: Bearer <JWT>
Content-Type: application/json

{
  "animalId": "cmur9pcz80001tpk0rtwp61v1"
}
```

Resposta (`200 OK`):
```json
{
  "processed": true,
  "remainingQueued": 0,
  "ics": {
    "aiAvailable": true,
    "status": "CALCULATED",
    "score": 4.25,
    "classification": "Sobrepeso",
    "slaughterReady": true,
    "slaughterStatus": "READY",
    "aiModelVersion": "yolo26m-ics-v1"
  }
}
```

---

## 10. Testes e Verificação

Não há suíte de testes unitários automatizados (`npm test` / Jest) configurada em `src/`. A validação do projeto é realizada via checagem estática, build de produção, validação de migrações e hooks Git (`husky`):

```bash
npm run typecheck    # npx tsc --noEmit
npm run build        # prisma generate && nest build
npm run db:check     # node scripts/check-migrations.js --with-db
```

---

## Melhorias para a Próxima Equipe (Roadmap / Handoff)

1. **Utilizar o sistema de coleta desenvolvido (`CattleCapture`) para gerar um dataset próprio:** Reunir capturas padronizadas com validação anatômica e exportação estruturada (`ZIP` + `metadata.csv` + `manifest.json`).
2. **Consultar especialista para realizar anotações do dataset:** Envolver um médico-veterinário ou zootecnista na rotulagem padronizada das imagens (escala ICS 1,0–5,0 e aptidão).
3. **Separar a IA de ICS do backend principal (se necessário):** Extrair o motor `ics_yolo26m.onnx` para um worker/microserviço dedicado (`ICS_SERVICE_URL`), mantendo a fila persistente `IcsJob` na API REST NestJS.
4. **Adicionar a nova IA de ICS gerada com o dataset próprio no sistema:** Treinar o novo modelo sobre o dataset anotado e plugar os pesos atualizados no `AiVisionService` / `IcsService`.
