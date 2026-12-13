
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';

export class ThreeTierStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // 1. Reference existing ECR repositories
    const backendRepository = ecr.Repository.fromRepositoryName(
      this,
      'BackendRepository',
      'three-tier-backend',
    );

    const frontendRepository = ecr.Repository.fromRepositoryName(
      this,
      'FrontendRepository',
      'three-tier-frontend',
    );

    // 2. Network: two AZs, one NAT Gateway, isolated database subnets
    const vpc = new ec2.Vpc(this, 'AppVpc', {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        { name: 'database', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });

    // 3. Database credentials in Secrets Manager
    const dbSecret = new rds.DatabaseSecret(this, 'DbSecret', {
      username: 'appuser',
    });

    // 4. PostgreSQL database
    const database = new rds.DatabaseInstance(this, 'PostgresDatabase', {
      engine: rds.DatabaseInstanceEngine.postgres({
        version: rds.PostgresEngineVersion.of('16.15', '16'),
      }),
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.T4G,
        ec2.InstanceSize.MICRO,
      ),
      vpc,
      credentials: rds.Credentials.fromSecret(dbSecret),
      databaseName: 'appdb',
      allocatedStorage: 20,
      storageEncrypted: true,
      multiAz: false,
      publiclyAccessible: false,
      vpcSubnets: { subnetGroupName: 'database' },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      deletionProtection: false,
    });

    // 5. ECS cluster
    const cluster = new ecs.Cluster(this, 'AppCluster', { vpc });

    // 6. Security groups
    const albSg = new ec2.SecurityGroup(this, 'AlbSecurityGroup', {
      vpc,
      allowAllOutbound: true,
    });

    albSg.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(80),
      'Allow public HTTP traffic',
    );

    const backendSg = new ec2.SecurityGroup(this, 'BackendSecurityGroup', {
      vpc,
      allowAllOutbound: true,
    });

    backendSg.addIngressRule(
      albSg,
      ec2.Port.tcp(3000),
      'Allow traffic only from load balancer',
    );

    const frontendSg = new ec2.SecurityGroup(this, 'FrontendSecurityGroup', {
      vpc,
      allowAllOutbound: true,
    });

    frontendSg.addIngressRule(
      albSg,
      ec2.Port.tcp(80),
      'Allow traffic only from load balancer',
    );

    // 7. Backend task
    const backendTask = new ecs.FargateTaskDefinition(this, 'BackendTask', {
      cpu: 256,
      memoryLimitMiB: 512,
    });

    backendTask.addContainer('BackendContainer', {
      image: ecs.ContainerImage.fromEcrRepository(
        backendRepository,
        'latest',
      ),
      environment: {
        DB_HOST: database.instanceEndpoint.hostname,
        DB_PORT: '5432',
        DB_NAME: 'appdb',
      },
      secrets: {
        DB_USER: ecs.Secret.fromSecretsManager(dbSecret, 'username'),
        DB_PASSWORD: ecs.Secret.fromSecretsManager(dbSecret, 'password'),
      },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'backend' }),
      portMappings: [{ containerPort: 3000 }],
    });

    backendRepository.grantPull(backendTask.executionRole!);

    const backend = new ecs.FargateService(this, 'BackendService', {
      cluster,
      taskDefinition: backendTask,
      desiredCount: 1,
      assignPublicIp: false,
      securityGroups: [backendSg],
      vpcSubnets: {
        subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
      },
      // Fail a deployment that never becomes healthy and roll back automatically
      circuitBreaker: { enable: true, rollback: true },
    });

    // 8. Frontend task
    const frontendTask = new ecs.FargateTaskDefinition(this, 'FrontendTask', {
      cpu: 256,
      memoryLimitMiB: 512,
    });

    frontendTask.addContainer('FrontendContainer', {
      image: ecs.ContainerImage.fromEcrRepository(
        frontendRepository,
        'latest',
      ),
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'frontend' }),
      portMappings: [{ containerPort: 80 }],
    });

    frontendRepository.grantPull(frontendTask.executionRole!);

    const frontend = new ecs.FargateService(this, 'FrontendService', {
      cluster,
      taskDefinition: frontendTask,
      desiredCount: 1,
      assignPublicIp: false,
      securityGroups: [frontendSg],
      vpcSubnets: {
        subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
      },
      // Fail a deployment that never becomes healthy and roll back automatically
      circuitBreaker: { enable: true, rollback: true },
    });

    // 9. Only backend can access PostgreSQL
    database.connections.allowDefaultPortFrom(backendSg);

    // 10. Public Application Load Balancer
    const alb = new elbv2.ApplicationLoadBalancer(this, 'AppLoadBalancer', {
      vpc,
      internetFacing: true,
      securityGroup: albSg,
    });

    const listener = alb.addListener('HttpListener', {
      port: 80,
      open: false,
    });

    // API requests go to backend
    listener.addTargets('BackendTargets', {
      priority: 10,
      conditions: [
        elbv2.ListenerCondition.pathPatterns([
          '/api',
          '/api/*',
          '/health',
        ]),
      ],
      protocol: elbv2.ApplicationProtocol.HTTP,
      port: 3000,
      targets: [
        backend.loadBalancerTarget({
          containerName: 'BackendContainer',
          containerPort: 3000,
        }),
      ],
      healthCheck: { path: '/health' },
    });

    // All other requests go to frontend
    listener.addTargets('FrontendTargets', {
      protocol: elbv2.ApplicationProtocol.HTTP,
      port: 80,
      targets: [
        frontend.loadBalancerTarget({
          containerName: 'FrontendContainer',
          containerPort: 80,
        }),
      ],
    });

    // 11. Output application URL
    new cdk.CfnOutput(this, 'LoadBalancerURL', {
      value: `http://${alb.loadBalancerDnsName}`,
    });
  }
}
