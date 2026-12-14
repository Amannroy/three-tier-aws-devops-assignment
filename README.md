# Three-Tier Application on AWS (ECS Fargate + RDS + AWS CDK)

## 1. Project Overview

This project runs a simple three-tier web application on AWS: an **Nginx** web page, a **Node.js / Express** API and a **PostgreSQL** database.
All AWS infrastructure is written as code with **AWS CDK in TypeScript**: `cdk deploy` creates the stack and `cdk destroy` removes it.
A **GitHub Actions** workflow tests the infrastructure code and publishes the backend Docker image.

> **Status:** the stack was deployed to AWS and tested successfully, then **destroyed with `cdk destroy`** to avoid ongoing costs.
> **It is not running now.** To see it live, deploy it again (section 5B). It can also be run locally for free (section 5A).

---

## 2. Technologies Used

| Technology | What it does in this project |
|---|---|
| **Nginx** | Serves the web page (frontend) |
| **Node.js + Express** | The API, with `/api` and `/health` endpoints (backend) |
| **PostgreSQL 16** | The database: Amazon RDS on AWS, a Docker container locally |
| **Docker / Docker Compose** | Packages each tier as an image; runs all three tiers locally |
| **Amazon ECR** | A private registry that stores the Docker images |
| **Amazon ECS Fargate** | Runs the containers *without managing any servers*: AWS provides the machines |
| **Application Load Balancer (ALB)** | The single public entry point; sends each request to the right container based on its URL path |
| **Amazon VPC + Security Groups** | A private network, plus firewall rules that control which tier may talk to which |
| **AWS Secrets Manager** | A secure vault that creates and stores the database password, so it is never written in code |
| **Amazon CloudWatch Logs** | Collects container logs |
| **AWS CDK (TypeScript)** | Defines all of the AWS resources above as code |
| **GitHub Actions** | CI: tests the CDK code and pushes the backend image to ECR |

---

## 3. How the Project Works

```
                     Internet
                        │  HTTP :80
                        ▼
              Application Load Balancer          (public subnets)
               │                      │
     "/" (everything else)   "/api", "/api/*", "/health"
               ▼                      ▼
      Frontend (Nginx)        Backend (Node.js)  (private subnets, ECS Fargate)
                                      │  :5432, SSL
                                      ▼
                              RDS PostgreSQL     (isolated subnets, no internet)
```

1. The browser opens the load balancer URL. The ALB sends the request to the **frontend**, which returns the web page.
2. The page calls `/api`. The ALB sends every `/api` request to the **backend**, which returns `{"message":"Welcome to our three-tier application!"}`.
3. The ALB checks the backend's health on `/health`, which runs `SELECT 1` on the **database**. Healthy therefore means "the backend works *and* can reach the database".

Locally there is no load balancer, so Nginx does its job: `frontend/nginx.local.conf` forwards `/api` and `/health` to the backend.

---

## 4. Project Structure

```
aws-project/
├── .github/workflows/deploy.yml   # CI: CDK tests, cdk synth, build + push backend image
├── backend/
│   ├── server.js                  # Express API: GET /api and GET /health
│   ├── Dockerfile                 # backend image (node:22-alpine)
│   └── certs/global-bundle.pem    # public Amazon RDS certificate, used to verify the SSL connection
├── frontend/
│   ├── index.html                 # web page; calls /api
│   ├── Dockerfile                 # frontend image (nginx:alpine)
│   ├── nginx.conf                 # used on AWS: serves the page only
│   └── nginx.local.conf           # used locally: also forwards /api and /health
├── infra/                         # AWS CDK app (TypeScript)
│   ├── bin/infra.ts               # creates ThreeTierStack in region ap-south-1
│   ├── lib/infra-stack.ts         # all AWS resources are defined here
│   └── test/infra.test.ts         # 27 infrastructure tests (Jest)
└── docker-compose.yml             # local only: runs db + backend + frontend
```

---

## 5. How to Run the Project

### A. Run locally (free, no AWS account needed)

Requires **Docker Desktop**. From the `aws-project` folder:

```bash
docker compose up --build     # start all three tiers, then open http://localhost:8080
docker compose down           # stop (database data is kept)
docker compose down -v        # stop and delete the local database data
```

### B. Deploy to AWS

> ⚠️ **Cost warning:** while deployed, the NAT Gateway, database, load balancer and containers are billed **every hour**, even with no traffic. Always finish with Step 5.

**You need:** an AWS account, the **AWS CLI v2** (set up with `aws configure`), **Node.js 22** and **Docker Desktop**.
In every command, replace `<ACCOUNT_ID>` with your 12-digit AWS account ID. Start in the `aws-project` folder.

**Step 1: Prepare CDK** (only the first time in an account and region):

```bash
cd infra
npm ci
npx cdk bootstrap aws://<ACCOUNT_ID>/ap-south-1
cd ..
```

**Step 2: Create the two image repositories in ECR** (skip if they already exist):

```bash
aws ecr create-repository --repository-name three-tier-backend  --region ap-south-1
aws ecr create-repository --repository-name three-tier-frontend --region ap-south-1
```

**Step 3: Build both images and upload them to ECR** (the stack uses the `latest` tag):

```bash
aws ecr get-login-password --region ap-south-1 | docker login --username AWS --password-stdin <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com

docker build --platform linux/amd64 -t <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/three-tier-backend:latest ./backend
docker push <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/three-tier-backend:latest

docker build --platform linux/amd64 -t <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/three-tier-frontend:latest ./frontend
docker push <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/three-tier-frontend:latest
```

**Step 4: Create the AWS resources:**

```bash
cd infra
npx cdk synth     # preview: generates the CloudFormation template, changes nothing in AWS
npx cdk deploy    # creates everything
```

When it finishes, it prints **`LoadBalancerURL`**. Open that URL in a browser.

**Step 5: Delete the AWS resources when you are done** (from the `infra` folder):

```bash
npx cdk destroy
```

This deletes the stack, including the database. The ECR images, the `CDKToolkit` stack from Step 1 and the CloudWatch log groups are kept and can be deleted separately.

> If a failed deployment left `ThreeTierStack` in `ROLLBACK_COMPLETE` state, delete it before deploying again:
> `aws cloudformation delete-stack --stack-name ThreeTierStack --region ap-south-1`

### CI with GitHub Actions

On every push to `main`, `.github/workflows/deploy.yml` signs in to AWS with **GitHub OIDC** (temporary credentials, no stored keys), runs the 27 CDK tests, runs `cdk synth`, and pushes the backend image to ECR tagged with the commit SHA and `latest`.

**It does not deploy the application:** it never runs `cdk deploy` and does not build the frontend image. Deployment is the manual process above. The workflow needs a repository secret **`AWS_ROLE_ARN`** holding the ARN of an IAM role that trusts GitHub OIDC.

---

## 6. How to Test

| Where | Command | Expected result |
|---|---|---|
| Local | open http://localhost:8080 | *"Welcome to our three-tier application!"* |
| Local | `curl http://localhost:8080/api` | `{"message":"Welcome to our three-tier application!"}` |
| Local | `curl http://localhost:8080/health` | `{"status":"healthy","database":"connected"}` |
| Local | `docker compose ps` | `db` and `backend` are `healthy` |
| AWS (while deployed) | `curl http://<LoadBalancerURL>/api` | same as local `/api` |
| AWS (while deployed) | `curl http://<LoadBalancerURL>/health` | same as local `/health` |

Infrastructure tests (no AWS account needed):

```bash
cd infra
npm ci
npm test      # 27 tests: VPC, RDS, Secrets Manager, ECS, ALB routing, security groups
```

> On Windows PowerShell, type `curl.exe` instead of `curl`.

---

## 7. Security

- **Database password:** created by **Secrets Manager** and handed to the backend container by ECS at startup (`DB_USER`, `DB_PASSWORD`). It never appears in the code or the Docker image.
- **Database network:** RDS runs in **isolated subnets** with no internet access, is **not publicly accessible**, and accepts connections **only from the backend** on port 5432.
- **Encryption:** the backend connects to RDS over **SSL** and verifies the database's certificate. RDS storage is encrypted.
- **Application network:** only the **load balancer** is public. The frontend and backend run in private subnets with no public IP and accept traffic **only from the load balancer**.
- **CI access:** GitHub Actions uses **OIDC** instead of stored AWS keys. Its IAM role only works for this repository's `main` branch and only allows pushing images to ECR.
- **Local password:** `docker-compose.yml` uses a throwaway test value (override it with `LOCAL_DB_PASSWORD`). It is not an AWS secret.

**Possible improvements:** HTTPS with an ACM certificate, deploying images by commit SHA instead of `latest`, and Multi-AZ RDS for high availability.
