import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { ThreeTierStack } from '../lib/infra-stack';

// ---------------------------------------------------------------------------
// Test setup
// ---------------------------------------------------------------------------
// Synthesize the stack the same way `cdk synth` does:
//  - the same feature flags from cdk.json
//  - the same availability-zone lookup result from cdk.context.json
// A placeholder account ID (AWS's documentation example) is used, so no real
// account ID is needed and no AWS calls are made.
const TEST_ACCOUNT = '123456789012';
const REGION = 'ap-south-1';

const cdkJson = require('../cdk.json');
const cdkContext: Record<string, string[]> = require('../cdk.context.json');

const azKey = Object.keys(cdkContext).find((key) =>
  new RegExp(`^availability-zones:account=\\d+:region=${REGION}$`).test(key),
);
if (!azKey) {
  throw new Error(`cdk.context.json has no availability-zone entry for ${REGION}`);
}

const app = new cdk.App({
  context: {
    ...cdkJson.context,
    [`availability-zones:account=${TEST_ACCOUNT}:region=${REGION}`]: cdkContext[azKey],
  },
});
const stack = new ThreeTierStack(app, 'ThreeTierStack', {
  env: { account: TEST_ACCOUNT, region: REGION },
});
const template = Template.fromStack(stack);

// ---------------------------------------------------------------------------
// Helpers: find resources by what they ARE, not by generated logical IDs
// ---------------------------------------------------------------------------
type Resource = { Type: string; Properties: Record<string, any> };
type Resources = Record<string, Resource>;

const ofType = (type: string): Resources => template.findResources(type) as Resources;
const only = (resources: Resources): [string, Resource] => {
  const entries = Object.entries(resources);
  expect(entries).toHaveLength(1);
  return entries[0];
};

// { "Ref": "X" } -> "X"   and   { "Fn::GetAtt": ["X", "GroupId"] } -> "X"
const refId = (value: any): string => value?.Ref ?? value?.['Fn::GetAtt']?.[0];

// Subnet logical IDs grouped by the subnet type CDK tags them with
const subnetsOfType = (cdkType: 'Public' | 'Private' | 'Isolated'): string[] =>
  Object.entries(ofType('AWS::EC2::Subnet'))
    .filter(([, subnet]) =>
      (subnet.Properties.Tags ?? []).some(
        (tag: any) => tag.Key === 'aws-cdk:subnet-type' && tag.Value === cdkType,
      ),
    )
    .map(([id]) => id);

// The ECS service whose load balancer mapping points at the given container
const serviceFor = (containerName: string): Resource => {
  const matches = Object.values(ofType('AWS::ECS::Service')).filter((service) =>
    (service.Properties.LoadBalancers ?? []).some((lb: any) => lb.ContainerName === containerName),
  );
  expect(matches).toHaveLength(1);
  return matches[0];
};

const targetGroupIdFor = (containerName: string): string =>
  refId(serviceFor(containerName).Properties.LoadBalancers[0].TargetGroupArn);

const securityGroupIdFor = (containerName: string): string =>
  refId(serviceFor(containerName).Properties.NetworkConfiguration.AwsvpcConfiguration.SecurityGroups[0]);

// Every inbound rule in the template, whether written inline on the security
// group or as a separate AWS::EC2::SecurityGroupIngress resource
type IngressRule = { groupId: string; cidr?: string; sourceGroupId?: string; fromPort: any; toPort: any };
const allIngressRules = (): IngressRule[] => {
  const rules: IngressRule[] = [];
  for (const [id, sg] of Object.entries(ofType('AWS::EC2::SecurityGroup'))) {
    for (const rule of sg.Properties.SecurityGroupIngress ?? []) {
      rules.push({
        groupId: id,
        cidr: rule.CidrIp ?? rule.CidrIpv6,
        sourceGroupId: refId(rule.SourceSecurityGroupId),
        fromPort: rule.FromPort,
        toPort: rule.ToPort,
      });
    }
  }
  for (const rule of Object.values(ofType('AWS::EC2::SecurityGroupIngress'))) {
    rules.push({
      groupId: refId(rule.Properties.GroupId),
      cidr: rule.Properties.CidrIp ?? rule.Properties.CidrIpv6,
      sourceGroupId: refId(rule.Properties.SourceSecurityGroupId),
      fromPort: rule.Properties.FromPort,
      toPort: rule.Properties.ToPort,
    });
  }
  return rules;
};
const ingressRulesFor = (groupId: string) => allIngressRules().filter((rule) => rule.groupId === groupId);

// ---------------------------------------------------------------------------
// 1. VPC spans 2 Availability Zones
// ---------------------------------------------------------------------------
describe('1. VPC', () => {
  test('there is exactly one VPC', () => {
    template.resourceCountIs('AWS::EC2::VPC', 1);
  });

  test('subnets are spread across exactly 2 Availability Zones', () => {
    const azs = new Set(
      Object.values(ofType('AWS::EC2::Subnet')).map((subnet) => JSON.stringify(subnet.Properties.AvailabilityZone)),
    );
    expect(azs.size).toBe(2);
  });

  test('each tier (public, private, isolated) has one subnet in each of the 2 AZs', () => {
    const subnets = ofType('AWS::EC2::Subnet');
    for (const cdkType of ['Public', 'Private', 'Isolated'] as const) {
      const ofThisType = subnetsOfType(cdkType);
      expect(ofThisType).toHaveLength(2);
      const azs = new Set(ofThisType.map((id) => JSON.stringify(subnets[id].Properties.AvailabilityZone)));
      expect(azs.size).toBe(2);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Exactly 1 NAT Gateway
// ---------------------------------------------------------------------------
describe('2. NAT Gateway', () => {
  test('exactly one NAT Gateway exists, in a public subnet', () => {
    const [, nat] = only(ofType('AWS::EC2::NatGateway'));
    expect(subnetsOfType('Public')).toContain(refId(nat.Properties.SubnetId));
  });

  test('both private subnets send internet-bound traffic through that NAT Gateway', () => {
    const [natId] = only(ofType('AWS::EC2::NatGateway'));
    const associations = Object.values(ofType('AWS::EC2::SubnetRouteTableAssociation'));
    const routes = Object.values(ofType('AWS::EC2::Route'));

    for (const subnetId of subnetsOfType('Private')) {
      const routeTableId = refId(
        associations.find((a) => refId(a.Properties.SubnetId) === subnetId)!.Properties.RouteTableId,
      );
      const defaultRoute = routes.find(
        (r) => refId(r.Properties.RouteTableId) === routeTableId && r.Properties.DestinationCidrBlock === '0.0.0.0/0',
      );
      expect(defaultRoute).toBeDefined();
      expect(refId(defaultRoute!.Properties.NatGatewayId)).toBe(natId);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. RDS PostgreSQL, t4g.micro, not publicly accessible
// ---------------------------------------------------------------------------
describe('3. RDS database', () => {
  test('one PostgreSQL db.t4g.micro instance that is not publicly accessible', () => {
    template.resourceCountIs('AWS::RDS::DBInstance', 1);
    template.hasResourceProperties('AWS::RDS::DBInstance', {
      Engine: 'postgres',
      DBInstanceClass: 'db.t4g.micro',
      PubliclyAccessible: false,
    });
  });

  test('the database is placed only in the isolated subnets (no internet route)', () => {
    const [, db] = only(ofType('AWS::RDS::DBInstance'));
    const subnetGroup = ofType('AWS::RDS::DBSubnetGroup')[refId(db.Properties.DBSubnetGroupName)];
    const dbSubnets = subnetGroup.Properties.SubnetIds.map(refId).sort();
    expect(dbSubnets).toEqual(subnetsOfType('Isolated').sort());

    // Isolated subnets must not have any route to the internet
    const associations = Object.values(ofType('AWS::EC2::SubnetRouteTableAssociation'));
    const routes = Object.values(ofType('AWS::EC2::Route'));
    for (const subnetId of dbSubnets) {
      const routeTableId = refId(
        associations.find((a) => refId(a.Properties.SubnetId) === subnetId)!.Properties.RouteTableId,
      );
      expect(routes.filter((r) => refId(r.Properties.RouteTableId) === routeTableId)).toHaveLength(0);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. RDS credentials come from Secrets Manager
// ---------------------------------------------------------------------------
describe('4. Secrets Manager', () => {
  test('a generated secret holds the database username and password', () => {
    const [, secret] = only(ofType('AWS::SecretsManager::Secret'));
    expect(secret.Properties.GenerateSecretString).toMatchObject({
      GenerateStringKey: 'password',
      SecretStringTemplate: JSON.stringify({ username: 'appuser' }),
    });
  });

  test('RDS reads its master username and password from that secret', () => {
    const [secretId] = only(ofType('AWS::SecretsManager::Secret'));
    const resolveFromSecret = (field: string) => ({
      'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: secretId }, `:SecretString:${field}::}}`]],
    });
    template.hasResourceProperties('AWS::RDS::DBInstance', {
      MasterUsername: resolveFromSecret('username'),
      MasterUserPassword: resolveFromSecret('password'),
    });
  });

  test('the backend container receives DB_USER and DB_PASSWORD as ECS secrets, not plain environment variables', () => {
    const [secretId] = only(ofType('AWS::SecretsManager::Secret'));
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      ContainerDefinitions: [
        Match.objectLike({
          Name: 'BackendContainer',
          Secrets: Match.arrayWith([
            { Name: 'DB_USER', ValueFrom: { 'Fn::Join': ['', [{ Ref: secretId }, ':username::']] } },
            { Name: 'DB_PASSWORD', ValueFrom: { 'Fn::Join': ['', [{ Ref: secretId }, ':password::']] } },
          ]),
        }),
      ],
    });

    for (const taskDefinition of Object.values(ofType('AWS::ECS::TaskDefinition'))) {
      for (const container of taskDefinition.Properties.ContainerDefinitions) {
        const plainNames = (container.Environment ?? []).map((env: any) => env.Name);
        expect(plainNames).not.toContain('DB_PASSWORD');
        expect(plainNames).not.toContain('DB_USER');
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Frontend and backend run as ECS Fargate services
// ---------------------------------------------------------------------------
describe('5. ECS Fargate services', () => {
  test('there are exactly two ECS services, both on Fargate', () => {
    template.resourceCountIs('AWS::ECS::Service', 2);
    for (const service of Object.values(ofType('AWS::ECS::Service'))) {
      expect(service.Properties.LaunchType).toBe('FARGATE');
    }
  });

  test.each([
    ['BackendContainer', 3000],
    ['FrontendContainer', 80],
  ])('%s runs in a Fargate task definition and listens on port %i', (containerName, port) => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      RequiresCompatibilities: ['FARGATE'],
      NetworkMode: 'awsvpc',
      ContainerDefinitions: [
        Match.objectLike({ Name: containerName, PortMappings: [Match.objectLike({ ContainerPort: port })] }),
      ],
    });
  });

  test.each(['BackendContainer', 'FrontendContainer'])(
    'the %s service runs in private subnets without a public IP',
    (containerName) => {
      const network = serviceFor(containerName).Properties.NetworkConfiguration.AwsvpcConfiguration;
      expect(network.AssignPublicIp).toBe('DISABLED');
      expect(network.Subnets.map(refId).sort()).toEqual(subnetsOfType('Private').sort());
    },
  );

  test.each(['BackendContainer', 'FrontendContainer'])(
    'the %s service has a deployment circuit breaker with automatic rollback',
    (containerName) => {
      const deployment = serviceFor(containerName).Properties.DeploymentConfiguration;
      expect(deployment.DeploymentCircuitBreaker).toEqual({ Enable: true, Rollback: true });
    },
  );
});

// ---------------------------------------------------------------------------
// 6. Internet-facing Application Load Balancer
// ---------------------------------------------------------------------------
describe('6. Application Load Balancer', () => {
  test('one internet-facing Application Load Balancer in the public subnets', () => {
    const [, alb] = only(ofType('AWS::ElasticLoadBalancingV2::LoadBalancer'));
    expect(alb.Properties.Type).toBe('application');
    expect(alb.Properties.Scheme).toBe('internet-facing');
    expect(alb.Properties.Subnets.map(refId).sort()).toEqual(subnetsOfType('Public').sort());
  });

  test('it has one HTTP listener on port 80', () => {
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::Listener', 1);
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', { Port: 80, Protocol: 'HTTP' });
  });
});

// ---------------------------------------------------------------------------
// 7. Path-based routing: /api, /api/*, /health -> backend; everything else -> frontend
// ---------------------------------------------------------------------------
describe('7. ALB routing', () => {
  test('/api, /api/* and /health are forwarded to the backend target group', () => {
    const [, rule] = only(ofType('AWS::ElasticLoadBalancingV2::ListenerRule'));
    expect(rule.Properties.Conditions).toEqual([
      { Field: 'path-pattern', PathPatternConfig: { Values: ['/api', '/api/*', '/health'] } },
    ]);
    expect(rule.Properties.Actions).toEqual([
      { Type: 'forward', TargetGroupArn: { Ref: targetGroupIdFor('BackendContainer') } },
    ]);
  });

  test('all other traffic (the listener default) goes to the frontend target group', () => {
    const [, listener] = only(ofType('AWS::ElasticLoadBalancingV2::Listener'));
    expect(listener.Properties.DefaultActions).toEqual([
      { Type: 'forward', TargetGroupArn: { Ref: targetGroupIdFor('FrontendContainer') } },
    ]);
  });

  test('target groups use the right ports, and the backend is health-checked on /health', () => {
    const targetGroups = ofType('AWS::ElasticLoadBalancingV2::TargetGroup');
    const backendTg = targetGroups[targetGroupIdFor('BackendContainer')].Properties;
    const frontendTg = targetGroups[targetGroupIdFor('FrontendContainer')].Properties;

    expect(backendTg).toMatchObject({ Port: 3000, Protocol: 'HTTP', TargetType: 'ip', HealthCheckPath: '/health' });
    expect(frontendTg).toMatchObject({ Port: 80, Protocol: 'HTTP', TargetType: 'ip' });
  });
});

// ---------------------------------------------------------------------------
// 8. Security groups
// ---------------------------------------------------------------------------
describe('8. Security groups', () => {
  const albSgId = () => refId(only(ofType('AWS::ElasticLoadBalancingV2::LoadBalancer'))[1].Properties.SecurityGroups[0]);
  const dbSgId = () => refId(only(ofType('AWS::RDS::DBInstance'))[1].Properties.VPCSecurityGroups[0]);

  test('the ALB accepts HTTP (port 80) from the internet and nothing else', () => {
    const rules = ingressRulesFor(albSgId());
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ cidr: '0.0.0.0/0', fromPort: 80, toPort: 80 });
  });

  test('the frontend accepts traffic only from the ALB, on port 80', () => {
    const rules = ingressRulesFor(securityGroupIdFor('FrontendContainer'));
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ sourceGroupId: albSgId(), fromPort: 80, toPort: 80 });
    expect(rules[0].cidr).toBeUndefined();
  });

  test('the backend accepts traffic only from the ALB, on port 3000', () => {
    const rules = ingressRulesFor(securityGroupIdFor('BackendContainer'));
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ sourceGroupId: albSgId(), fromPort: 3000, toPort: 3000 });
    expect(rules[0].cidr).toBeUndefined();
  });

  test('the database accepts connections only from the backend, on the database port', () => {
    const [dbId] = only(ofType('AWS::RDS::DBInstance'));
    const rules = ingressRulesFor(dbSgId());
    expect(rules).toHaveLength(1);
    expect(rules[0].sourceGroupId).toBe(securityGroupIdFor('BackendContainer'));
    expect(rules[0].cidr).toBeUndefined();
    // The port is the database's own endpoint port (PostgreSQL default 5432)
    expect(rules[0].fromPort).toEqual({ 'Fn::GetAtt': [dbId, 'Endpoint.Port'] });
    expect(rules[0].toPort).toEqual({ 'Fn::GetAtt': [dbId, 'Endpoint.Port'] });
  });

  test('only the ALB security group allows traffic from the internet', () => {
    const openToInternet = allIngressRules().filter((rule) => rule.cidr === '0.0.0.0/0' || rule.cidr === '::/0');
    expect(openToInternet.map((rule) => rule.groupId)).toEqual([albSgId()]);
  });
});
