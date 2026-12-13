# infra: AWS CDK code for ThreeTierStack

This folder contains the infrastructure code for the CloudFormation stack **`ThreeTierStack`** (region `ap-south-1`), written with AWS CDK in TypeScript.

| File | Purpose |
|---|---|
| `bin/infra.ts` | Entry point: creates `ThreeTierStack` |
| `lib/infra-stack.ts` | Defines all AWS resources: VPC, NAT Gateway, RDS PostgreSQL, Secrets Manager, ECS Fargate services, Application Load Balancer, security groups |
| `test/infra.test.ts` | 25 CDK infrastructure tests (Jest) |

## Useful commands

Run these inside this `infra/` folder (after `npm ci` to install dependencies):

| Command | What it does |
|---|---|
| `npm test` | Runs the infrastructure tests against the synthesized template. Runs locally; no AWS calls. |
| `npx cdk synth` | Generates the CloudFormation template into `cdk.out/`. Does not deploy anything. |
| `npx cdk diff` | Shows what would change compared with the stack deployed in AWS. Needs AWS credentials; reads only, changes nothing. |

## More information

See the [root README.md](../README.md) for the architecture, local Docker Compose setup, deployment steps, cleanup and troubleshooting.
