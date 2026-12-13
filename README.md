# Three-Tier Application on AWS (ECS Fargate + RDS + AWS CDK)

A small three-tier web application with its AWS infrastructure defined as code:

- **Presentation tier:** a static web page served by **Nginx**
- **Application tier:** a **Node.js / Express** REST API
- **Data tier:** **PostgreSQL 16** (Amazon RDS on AWS, a Docker container locally)

The infrastructure (network, database, containers, load balancer, security groups) is written in **AWS CDK (TypeScript)**. A **GitHub Actions** workflow synthesizes the CDK stack and builds and pushes the backend image to Amazon ECR.

> **Current status (please read)**
>
> - **No AWS infrastructure for this application is currently running.** A previous deployment attempt failed and CloudFormation rolled it back. The causes were found and fixed in code (see [Troubleshooting](#11-troubleshooting)), but the stack has **not** been redeployed.
> - The [AWS deployment section](#7-aws-infrastructure-and-deployment) contains **instructions for a future deployment**. They are not proof of a successful deployment.
> - The application **has been tested locally** with Docker Compose (see [Local validation results](#local-validation-results)).
> - The GitHub Actions workflow **has run successfully on GitHub**. It authenticated to AWS with GitHub OIDC (no stored access keys), ran the CDK tests and `cdk synth`, and pushed the backend image to ECR tagged with the commit SHA and `latest`.

---

## Table of contents

1. [Project overview](#1-project-overview)
2. [Architecture](#2-architecture)
3. [Technologies used](#3-technologies-used)
4. [Project structure](#4-project-structure)
5. [Prerequisites](#5-prerequisites)
6. [Run locally with Docker Compose](#6-run-locally-with-docker-compose)
7. [AWS infrastructure and deployment](#7-aws-infrastructure-and-deployment)
8. [CI/CD with GitHub Actions](#8-cicd-with-github-actions)
9. [Secrets Manager and network isolation](#9-secrets-manager-and-network-isolation)
10. [Cleanup and AWS cost warning](#10-cleanup-and-aws-cost-warning)
11. [Troubleshooting](#11-troubleshooting)
12. [Known limitations and possible improvements](#12-known-limitations-and-possible-improvements)

---

## 1. Project overview

| Component | What it does |
|---|---|
| **Frontend** (`frontend/`) | Nginx serves `index.html`. The page's JavaScript calls `GET /api` and shows the message it receives. |
| **Backend** (`backend/`) | Express API on port **3000**. `GET /api` returns a welcome message. `GET /health` runs `SELECT 1` against PostgreSQL and returns **200** (healthy) or **503** (database unreachable). |
| **Database** | PostgreSQL 16, database `appdb`, user `appuser`. |
| **Infrastructure** (`infra/`) | AWS CDK app that defines the CloudFormation stack `ThreeTierStack` in region **`ap-south-1`** (Mumbai). |
| **CI** (`.github/workflows/deploy.yml`) | On every push to `main`: `cdk synth`, then build the backend image and push it to ECR tagged with the commit SHA (and `latest`). |

Backend endpoints:

| Method and path | Response |
|---|---|
| `GET /api` | `{"message":"Welcome to our three-tier application!"}` |
| `GET /health` | `{"status":"healthy","database":"connected"}` (HTTP 200), or `{"status":"unhealthy","database":"disconnected"}` (HTTP 503) |

---

## 2. Architecture

### On AWS (as defined in `infra/lib/infra-stack.ts`)

```
                         Internet
                            │  HTTP :80
                            ▼
┌──────────────────────── VPC (2 Availability Zones) ─────────────────────────┐
│                                                                             │
│  Public subnets   ┌─────────────────────────────────┐   ┌─────────────┐     │
│  (AZ a, AZ b)     │ Application Load Balancer       │   │ NAT Gateway │     │
│                   │ /api, /api/*, /health → backend │   │    (1)      │     │
│                   │ everything else       → frontend│   └──────▲──────┘     │
│                   └───────┬─────────────────┬───────┘          │ outbound   │
│                           │ :80             │ :3000            │ only (ECR, │
│  Private subnets  ┌───────▼──────┐   ┌──────▼───────┐          │ logs,      │
│  (AZ a, AZ b)     │ Frontend     │   │ Backend      │──────────┘ secrets)   │
│                   │ ECS Fargate  │   │ ECS Fargate  │                       │
│                   │ Nginx :80    │   │ Node :3000   │                       │
│                   └──────────────┘   └──────┬───────┘                       │
│                                             │ :5432 (SSL, cert verified)    │
│  Isolated subnets                   ┌───────▼────────┐                      │
│  (AZ a, AZ b)                       │ RDS PostgreSQL │   no internet route  │
│                                     │ db.t4g.micro   │                      │
│                                     └────────────────┘                      │
└─────────────────────────────────────────────────────────────────────────────┘
   Secrets Manager: DB username/password → injected into the backend container
   CloudWatch Logs: container logs for frontend and backend
   Amazon ECR: three-tier-frontend and three-tier-backend images
```

How a request flows:

1. The browser opens `http://<load-balancer-dns>/`. The ALB has no `/api` match, so it forwards the request to a **frontend** task, which returns `index.html`.
2. The page's JavaScript calls `fetch("/api")`. The request goes back to the **same ALB**, which matches the `/api` rule and forwards it **directly to a backend task**. Nginx is not involved in API traffic on AWS.
3. The ALB checks backend health with `GET /health`. That endpoint queries PostgreSQL, so "healthy" means "the app runs **and** can reach the database".

### Locally (Docker Compose)

```
Browser ──► http://localhost:8080
              │
     frontend (Nginx :80) ── "/" → index.html
              │ "/api", "/api/…", "/health"   ← local-only Nginx rules play the ALB's role
              ▼
     backend (Node :3000)  ── DB_HOST=db, DB_SSL=false
              │
              ▼
     db (postgres:16-alpine :5432)
```

Local vs AWS at a glance:

| Concern | Local (Docker Compose) | AWS |
|---|---|---|
| Public entry point | frontend container on `localhost:8080` | Application Load Balancer, port 80 |
| Who routes `/api` and `/health` | Nginx, using `frontend/nginx.local.conf` | ALB listener rule (priority 10) |
| How the backend is found | Compose DNS name `backend` | ALB target group (task IP addresses) |
| Database | `postgres:16-alpine` container | RDS PostgreSQL 16.15, `db.t4g.micro` |
| Database password | local test value in `docker-compose.yml` | generated and stored by Secrets Manager |
| Database SSL | off (`DB_SSL=false`) | on, with the certificate verified against the Amazon RDS CA bundle |

---

## 3. Technologies used

| Area | Technology |
|---|---|
| Frontend | Nginx (`nginx:alpine` image), HTML and JavaScript |
| Backend | Node.js 22 (`node:22-alpine` image), Express 5, `pg` (node-postgres) 8, `dotenv` |
| Database | PostgreSQL 16: Amazon RDS on AWS, `postgres:16-alpine` locally |
| Containers | Docker, Docker Compose |
| Container registry | Amazon ECR |
| Compute | Amazon ECS on AWS Fargate (serverless containers) |
| Networking | Amazon VPC, public/private/isolated subnets, NAT Gateway, Application Load Balancer, security groups |
| Secrets | AWS Secrets Manager |
| Logs | Amazon CloudWatch Logs |
| Infrastructure as Code | AWS CDK v2 (`aws-cdk-lib`) in TypeScript → AWS CloudFormation |
| CI | GitHub Actions |

---

## 4. Project structure

```
aws-project/
├── .github/
│   └── workflows/
│       └── deploy.yml          # CI: cdk synth + build/push backend image to ECR
├── backend/
│   ├── certs/
│   │   └── global-bundle.pem   # Amazon RDS public CA bundle (for verifying the DB certificate)
│   ├── .dockerignore
│   ├── Dockerfile              # node:22-alpine image for the API
│   ├── package.json
│   ├── package-lock.json
│   └── server.js               # Express API: /api and /health
├── frontend/
│   ├── Dockerfile              # nginx:alpine image (copies index.html + nginx.conf)
│   ├── index.html              # web page; calls fetch("/api")
│   ├── nginx.conf              # AWS config: static files only (the ALB routes /api)
│   └── nginx.local.conf        # LOCAL ONLY: also proxies /api and /health to the backend
├── infra/                      # AWS CDK app (TypeScript)
│   ├── bin/infra.ts            # entry point: creates ThreeTierStack in ap-south-1
│   ├── lib/infra-stack.ts      # all AWS resources are defined here
│   ├── test/infra.test.ts      # 27 passing CDK infrastructure tests (Jest), see section 12
│   ├── cdk.json                # tells the CDK CLI how to run the app
│   ├── cdk.context.json        # cached AWS lookups (availability zones)
│   ├── package.json / package-lock.json
│   ├── tsconfig.json / jest.config.js
│   ├── AGENTS.md               # generated by `cdk init`
│   └── README.md               # short guide to the CDK folder and its commands
├── docker-compose.yml          # LOCAL ONLY: runs db + backend + frontend
├── .gitignore
└── README.md
```

---

## 5. Prerequisites

**For local development:**

- [Docker Desktop](https://www.docker.com/products/docker-desktop/) (includes Docker Compose v2)
- Git

**Additionally, for AWS deployment:**

- An AWS account and the **AWS CLI v2**, configured with credentials (`aws configure`). Never commit credentials to this repository.
- **Node.js 22** and npm (for the CDK app)
- Permission to create VPC, ECS, RDS, ELB, IAM, Secrets Manager, CloudWatch Logs and ECR resources

**For CI (GitHub Actions):**

- An IAM role that GitHub Actions assumes through **GitHub OIDC** (in this project: `GitHubActionsECRPushRole`), with the GitHub OIDC identity provider configured in the AWS account
- A repository Actions secret named **`AWS_ROLE_ARN`** containing that role's ARN (Settings → Secrets and variables → Actions)
- **No AWS access keys are stored in GitHub.** The role's trust policy accepts only workflows from this repository's `main` branch, and its permissions allow only ECR login and pushing images to `three-tier-backend` and `three-tier-frontend`.

---

## 6. Run locally with Docker Compose

Docker Compose starts all three tiers on your computer with one command. **This runs only on your machine. It creates nothing in AWS and costs nothing.**

```bash
# from the project root
docker compose up --build
```

Then open **http://localhost:8080**. The page should show *"Welcome to our three-tier application!"*.

Startup order is enforced with health checks: `db` must accept connections (`pg_isready`), then `backend` must answer `/health` with 200, then `frontend` starts.

Useful commands:

```bash
docker compose up --build -d     # start in the background
docker compose ps                # show containers and their health
docker compose logs backend      # show one service's logs
curl http://localhost:8080/api
curl http://localhost:8080/health

docker compose down              # stop and remove containers; database data is KEPT
docker compose down -v           # stop and ALSO DELETE the database volume (all local data)
```

> `docker compose down -v` deletes the named volume `db-data`, which holds the local PostgreSQL data. Use it only when you want a completely fresh database.

What is local-only:

- `docker-compose.yml` and `frontend/nginx.local.conf` are **never used on AWS**.
- Compose mounts `nginx.local.conf` over the image's Nginx config at runtime; the frontend image itself is not changed.
- `DB_SSL=false` is set only in `docker-compose.yml`, because the local PostgreSQL has no SSL. On AWS the variable is not set, so SSL stays on.
- Only the frontend publishes a port (`8080`). The backend and database are reachable only inside the Compose network, which mirrors AWS where only the load balancer is public.

The local database password in `docker-compose.yml` is a throwaway development value (it can be overridden with the `LOCAL_DB_PASSWORD` environment variable). It is not an AWS secret.

### Local validation results

The following was tested locally with Docker Compose:

| Test | Result |
|---|---|
| `docker compose config` | valid |
| All three containers start; `db` and `backend` report healthy | passed |
| `GET http://localhost:8080/` | HTTP 200, page returned |
| `GET /api` through Nginx | HTTP 200, welcome message |
| `GET /health` through Nginx | HTTP 200, `{"status":"healthy","database":"connected"}` |
| Headless browser loads the page and the JavaScript `fetch("/api")` succeeds | passed |
| PostgreSQL's `pg_stat_activity` shows a connection from the backend container | passed |
| Backend (`localhost:3000`) and database (`localhost:5432`) not reachable from the host | passed |

The backend's SSL behaviour was also tested in local containers: it connects with SSL when the certificate is valid, and refuses wrong CAs, a missing CA file and hostname mismatches. It also survives a database restart.

---

## 7. AWS infrastructure and deployment

### What the CDK stack creates (`ThreeTierStack`, region `ap-south-1`)

| Resource | Configuration | Why |
|---|---|---|
| **VPC** | 2 Availability Zones, 3 subnet types: `public`, `private` (with egress), `database` (isolated) | Spread across two data centres; each tier only gets the network access it needs |
| **NAT Gateway** | 1 (in a public subnet) | Lets private tasks make *outbound* calls (pull images from ECR, write logs, read secrets) without being reachable from the internet. One instead of two keeps cost down. |
| **RDS PostgreSQL** | engine 16.15, `db.t4g.micro`, 20 GB, storage encrypted, `publiclyAccessible: false`, single-AZ, isolated subnets | The data tier is completely private |
| **Secrets Manager secret** | `rds.DatabaseSecret` (construct ID `DbSecret`), username `appuser`, generated password | No password in code |
| **ECS cluster** | runs both services on **Fargate** | No servers to manage |
| **Backend service** | 1 task, 0.25 vCPU / 512 MiB, private subnets, no public IP, image `three-tier-backend:latest`, `DB_*` settings as environment variables and secrets | API tier |
| **Frontend service** | 1 task, 0.25 vCPU / 512 MiB, private subnets, no public IP, image `three-tier-frontend:latest` | Web tier |
| **Application Load Balancer** | internet-facing, HTTP listener on port 80 | The only public entry point |
| **Listener rule** | priority 10: `/api`, `/api/*`, `/health` → backend target group (port 3000, health check `/health`); default → frontend target group (port 80) | Path-based routing |
| **CloudWatch log groups** | one per container (`awslogs` driver) | Container logs |
| **Output** | `LoadBalancerURL` | The URL to open after deployment |

Security groups (the "firewall rules"):

| Security group | Allows inbound from | Port |
|---|---|---|
| ALB | anywhere (`0.0.0.0/0`) | 80 |
| Frontend | ALB security group only | 80 |
| Backend | ALB security group only | 3000 |
| RDS | Backend security group only | 5432 |

The two ECR repositories (`three-tier-frontend`, `three-tier-backend`) are **not created by the stack**. CDK imports them by name with `ecr.Repository.fromRepositoryName`, so they must exist, and contain a `latest` image, **before** deployment.

### Deployment steps (for a future deployment)

> These are instructions, not a record of a successful deployment. Deploying creates resources that **cost money every hour** (see [section 10](#10-cleanup-and-aws-cost-warning)). Replace `<ACCOUNT_ID>` with your 12-digit AWS account ID.

**0. If an earlier `ThreeTierStack` exists in `ROLLBACK_COMPLETE` state**, it cannot be updated. Delete it first:

```bash
aws cloudformation delete-stack --stack-name ThreeTierStack --region ap-south-1
```

**1. Bootstrap CDK** (once per account and region; creates the `CDKToolkit` stack):

```bash
cd infra
npm ci
npx cdk bootstrap aws://<ACCOUNT_ID>/ap-south-1
```

**2. Create the ECR repositories** (only if they do not exist yet):

```bash
aws ecr create-repository --repository-name three-tier-backend  --region ap-south-1
aws ecr create-repository --repository-name three-tier-frontend --region ap-south-1
```

**3. Build and push both images** (Fargate runs `linux/amd64` by default):

```bash
aws ecr get-login-password --region ap-south-1 | docker login --username AWS --password-stdin <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com

docker build --platform linux/amd64 -t <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/three-tier-backend:latest ./backend
docker push <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/three-tier-backend:latest

docker build --platform linux/amd64 -t <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/three-tier-frontend:latest ./frontend
docker push <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/three-tier-frontend:latest
```

**4. Review and deploy the stack:**

```bash
cd infra
npx cdk synth     # generate the CloudFormation template (no AWS changes)
npx cdk diff      # show what would change
npx cdk deploy    # create the resources (asks for confirmation of IAM/security changes)
```

**5. Open the application:** `cdk deploy` prints the `LoadBalancerURL` output. Open it in a browser and check `<url>/api` and `<url>/health`.

---

## 8. CI/CD with GitHub Actions

File: `.github/workflows/deploy.yml`. Name: **"CDK Synth and Backend Image"**. Trigger: every push to `main`.

| Step | What it does |
|---|---|
| Checkout code | Copies the repository onto a fresh GitHub-hosted Ubuntu runner |
| Configure AWS credentials (GitHub OIDC) | Exchanges a short-lived GitHub OIDC token for temporary AWS credentials by assuming the role in the `AWS_ROLE_ARN` secret (region `ap-south-1`). This needs `permissions: id-token: write`. No access keys are stored in GitHub, and the role only works for this repository's `main` branch. |
| Setup Node.js | Installs Node.js 22 |
| Install CDK dependencies | `npm ci` in `infra/` (exact versions from `package-lock.json`) |
| Run CDK infrastructure tests | `npm test` in `infra/`: runs the 27 Jest tests against the synthesized template. If any test fails, the workflow stops here, so no template is synthesized and no image is pushed. |
| Synthesize CDK | `npx cdk synth`: turns the TypeScript stack into a CloudFormation template. This validates the infrastructure code; it **does not deploy**. |
| Log in to Amazon ECR | `aws-actions/amazon-ecr-login@v2` (`id: login-ecr`) logs Docker in and outputs the registry address |
| Build and push backend image | Builds `./backend`, tags it `three-tier-backend:<commit SHA>`, pushes it, then also tags and pushes `:latest` |

Why two tags? The **commit SHA** tag tells you exactly which code is in each image and lets you roll back to it. **`latest`** is the tag the CDK stack currently deploys.

What the workflow does **not** do: it does not run `cdk deploy`, and it does not build the frontend image.

Validation status: the workflow file was checked locally with a YAML parser and [`actionlint`](https://github.com/rhysd/actionlint) (no problems found), and the build command was tested locally. **It has not yet been run on GitHub.**

---

## 9. Secrets Manager and network isolation

The database password is generated by AWS Secrets Manager, and ECS injects it into the backend container at runtime as a secret environment variable (`DB_PASSWORD`), so it is never hard-coded in source code or baked into the Docker image. The RDS PostgreSQL instance runs in isolated subnets with no internet route and is not publicly accessible, and its security group accepts connections only from the backend's security group on port 5432. Only the Application Load Balancer is exposed to the internet, while the frontend and backend Fargate tasks run in private subnets and accept traffic only from the load balancer.

---

## 10. Cleanup and AWS cost warning

> **Cost warning:** while the stack is deployed, several resources are billed **every hour even with no traffic**, most notably the **NAT Gateway**, the **RDS instance**, the **Application Load Balancer**, the two **Fargate tasks** and the public IPv4 addresses. Destroy the stack when you are not using it, and check **Billing → Bills** or **Cost Explorer** in the AWS console. Billing data can lag by up to 24 hours.

Remove the AWS resources:

```bash
cd infra
npx cdk destroy
```

`cdk destroy` deletes the stack. The RDS instance uses `RemovalPolicy.DESTROY`, so the database and its data are deleted too. Some items are **not** removed by the stack and may need manual cleanup:

| Item | Why it remains | How to remove (after checking it is no longer needed) |
|---|---|---|
| CloudWatch log groups named `ThreeTierStack-…` | CDK retains container log groups by default | AWS console → CloudWatch → Log groups, or `aws logs delete-log-group --log-group-name <name> --region ap-south-1` |
| Images in `three-tier-backend` / `three-tier-frontend` | The repositories are not managed by the stack | AWS console → ECR, or `aws ecr delete-repository --repository-name <name> --force --region ap-south-1` |
| `CDKToolkit` stack (S3 bucket, ECR repository) | Created by `cdk bootstrap`; shared by all CDK apps in the account and region | Keep it if you will deploy with CDK again |

These leftovers are storage only and cost very little, but they are not free.

Local cleanup:

```bash
docker compose down        # keep local database data
docker compose down -v     # also delete local database data
```

---

## 11. Troubleshooting

### Docker / local

| Symptom | Cause | Fix |
|---|---|---|
| `failed to connect to the docker API` / `cannot find the file specified` (Windows) | Docker Desktop is not running | Start Docker Desktop (or run `docker desktop start`) and retry |
| `Bind for 0.0.0.0:8080 failed: port is already allocated` | Another program uses port 8080 | Stop that program, or change `"8080:80"` in `docker-compose.yml` to another port such as `"8081:80"` |
| Page shows *"Unable to connect to backend."* locally | The backend is not healthy, or the frontend was started without the local Nginx config | `docker compose ps` and `docker compose logs backend`. Always start with `docker compose up` so that `nginx.local.conf` is mounted. |
| `dependency failed to start: container ... is unhealthy` | `db` or `backend` failed its health check | `docker compose logs db backend`. The backend logs the reason after `Health check failed:`. |

### Database SSL

The backend's database SSL mode is printed at startup, for example `Backend running on port 3000 (database SSL: on, verifying certificate with /app/certs/global-bundle.pem)`. Database errors are logged as `Health check failed: database error <code>: <message>`.

| Logged error | Cause | Fix |
|---|---|---|
| `no pg_hba.conf entry for host ..., no encryption` | The database requires SSL but the client connected without it. RDS PostgreSQL 15+ sets `rds.force_ssl = 1` by default. | Do **not** set `DB_SSL=false` on AWS. SSL is on by default. |
| `The server does not support SSL connections` | SSL is on, but the database (for example local PostgreSQL) has no SSL | Set `DB_SSL=false` for local databases only (already done in `docker-compose.yml`) |
| `SELF_SIGNED_CERT_IN_CHAIN` and the startup log says `CA file not found` | The Amazon RDS CA bundle is missing from the image | Make sure `backend/certs/global-bundle.pem` exists and the Dockerfile contains `COPY certs/ ./certs/`, then rebuild the image |
| `ERR_TLS_CERT_ALTNAME_INVALID` | `DB_HOST` does not match the name in the database certificate | Use the RDS endpoint hostname (the CDK stack sets this automatically) |
| `28P01 password authentication failed` | Wrong username or password | On AWS, check that the task reads `DB_USER` / `DB_PASSWORD` from the stack's Secrets Manager secret |

The CA bundle is a public file from `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`. Amazon occasionally updates it, so refreshing the file from that URL is a normal maintenance task. To use a different file, set `DB_SSL_CA_FILE`.

### ECS / CloudFormation

| Symptom | Cause | Fix |
|---|---|---|
| CloudFormation stays in `CREATE_IN_PROGRESS` on an ECS service for hours | ECS keeps replacing failing tasks. Without a deployment circuit breaker, CloudFormation waits up to about 3 hours before failing. | ECS console → cluster → service → **Tasks** (filter *Stopped*) → read the *stopped reason*, and check the service's CloudWatch logs |
| Frontend log: `host not found in upstream "backend"` | The Nginx config used `proxy_pass http://backend:3000`. Docker Compose provides that DNS name; **ECS Fargate does not**, so Nginx exits at startup. | Already fixed: `frontend/nginx.conf` serves static files only and the ALB routes `/api`. Rebuild and push the frontend image after any config change. |
| Backend log shows `Backend running on port 3000`, then `npm error signal SIGTERM` every few minutes | Not a crash: ECS is stopping tasks that keep **failing the ALB health check** (`/health` returns 503) | Look for the `Health check failed:` line for the real database error (see the SSL table above) |
| `CannotPullContainerError` | The ECR repository or `latest` image does not exist, or the task cannot reach ECR | Push the image (section 7, step 3) and check that the NAT Gateway exists |
| `Stack ... is in ROLLBACK_COMPLETE state and can not be updated` | A failed first deployment leaves an empty stack that cannot be updated | Delete the stack (section 7, step 0), then deploy again |
| AWS CLI on Windows: `'charmap' codec can't encode character` when reading logs | The Windows console encoding cannot print some characters | Set `PYTHONUTF8=1` (and `PYTHONIOENCODING=utf-8`) in the shell before running the command |

---

## 12. Known limitations and possible improvements

Choices made to keep this assignment simple, and what a production setup would change:

- **Deployment circuit breakers are enabled** on both ECS services (`circuitBreaker: { enable: true, rollback: true }`), so a deployment whose tasks keep failing is stopped and rolled back by ECS instead of hanging for hours. This is checked by the CDK tests but has not yet been exercised in a real deployment.
- **Images are deployed with the `latest` tag**, so a deployment is not pinned to a specific build. Pass the commit SHA tag into the CDK stack instead.
- **HTTP only (port 80).** Add an HTTPS listener with an ACM certificate.
- **Single-AZ RDS and one NAT Gateway** to reduce cost. Use Multi-AZ RDS and one NAT Gateway per AZ for high availability.
- **The backend health check depends on the database**, so a short database outage causes ECS to replace backend tasks. Separate "is the app alive" checks from "is the database reachable" checks.
- **The CI role and OIDC provider were created with the AWS CLI, not in CDK.** CI authenticates with GitHub OIDC, so no long-lived AWS access keys are stored, and `GitHubActionsECRPushRole` is limited to this repository's `main` branch and to pushing images to the two ECR repositories. Defining the provider and role as code would make this setup repeatable.
- **CI builds only the backend image** and does not deploy.
- **`infra/test/infra.test.ts` contains 27 passing CDK infrastructure tests** (Jest with `aws-cdk-lib/assertions`, run with `npm test` in `infra/`). They verify the VPC, NAT Gateway, RDS settings, Secrets Manager, Fargate services, ALB routing, security groups and the ECS deployment circuit breakers. They check the synthesized CloudFormation template, not a live deployment. The CI workflow runs them on every push to `main`, before `cdk synth`.
