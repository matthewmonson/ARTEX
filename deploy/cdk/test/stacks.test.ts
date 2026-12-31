import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { config } from '../lib/config';
import { DataStack } from '../lib/data-stack';
import { HostStack } from '../lib/host-stack';
import { ModelStack } from '../lib/model-stack';
import { MACHINE_STACKS, NetworkStack } from '../lib/network-stack';

const env = { account: '111111111111', region: config.region };
const app = new App();
const dataStack = new DataStack(app, 'ArtexData', { env, config });
const modelZone = config.zones[1];
const networkStack = new NetworkStack(app, 'ArtexNetwork', { env, config, modelBucket: dataStack.modelBucket });
const modelStack = new ModelStack(app, MACHINE_STACKS.model, {
  env,
  config,
  network: networkStack,
  data: dataStack,
  modelZone,
});
const hostStack = new HostStack(app, MACHINE_STACKS.host, {
  env,
  config,
  network: networkStack,
  data: dataStack,
  modelZone,
  images: { path: __filename, hash: 'test' },
});
const [data, network, model, host] = [dataStack, networkStack, modelStack, hostStack].map((stack) => Template.fromStack(stack));

type Resource = { Properties: Record<string, any> };
const resources = (template: Template, type: string) => Object.values(template.findResources(type)) as Resource[];

test('nothing has a route to or from the internet', () => {
  for (const template of [data, network, model, host]) {
    for (const type of ['InternetGateway', 'NatGateway', 'EgressOnlyInternetGateway', 'EIP', 'VPNGateway', 'TransitGatewayAttachment', 'Route']) {
      template.resourceCountIs(`AWS::EC2::${type}`, 0);
    }
  }
  assert.equal(resources(network, 'AWS::EC2::Subnet').some((subnet) => subnet.Properties.MapPublicIpOnLaunch), false);
});

test('each machine accepts one kind of connection, from one place', () => {
  const rules = (type: string) => resources(network, `AWS::EC2::SecurityGroup${type}`).map(({ Properties: p }) => p);
  const named = (list: Array<Record<string, any>>) => list.map((p) => `${p.Description}: ${p.FromPort}`).sort();
  const machines = ['ARTEX host to AI model: 8000', 'Operator to ARTEX host: 22'];
  assert.deepEqual(named(rules('Ingress')), machines);
  assert.ok(rules('Ingress').every((rule) => rule.SourceSecurityGroupId));

  const s3 = rules('Egress').filter((rule) => rule.DestinationPrefixListId === config.s3PrefixList);
  assert.deepEqual(named(rules('Egress').filter((rule) => rule.DestinationSecurityGroupId)), machines);
  assert.equal(rules('Egress').length, machines.length + s3.length);

  const inline = resources(network, 'AWS::EC2::SecurityGroup').flatMap(({ Properties: p }) => [
    ...(p.SecurityGroupIngress ?? []),
    ...(p.SecurityGroupEgress ?? []),
  ]);
  // CDK writes this impossible address to mean "no outbound traffic".
  assert.ok(inline.every((rule) => rule.CidrIp === '255.255.255.255/32'), JSON.stringify(inline));
  for (const template of [model, host]) template.resourceCountIs('AWS::EC2::SecurityGroup', 0);
});

test('S3 is the only AWS service in reach, read-only and limited to three buckets', () => {
  const [endpoint, ...others] = resources(network, 'AWS::EC2::VPCEndpoint');
  assert.deepEqual(others, []);
  assert.equal(endpoint.Properties.VpcEndpointType, 'Gateway');
  const statements = endpoint.Properties.PolicyDocument.Statement;
  assert.equal(statements.length, 3);
  for (const { Action, Resource } of statements) {
    assert.ok([Action].flat().every((action: string) => ['s3:GetObject', 's3:ListBucket'].includes(action)));
    assert.doesNotMatch(JSON.stringify(Resource), /s3:::\*/);
  }
});

test('DNS refuses every name that is not listed', () => {
  network.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroup', {
    FirewallRules: [
      Match.objectLike({ Action: 'ALLOW', Priority: 100 }),
      Match.objectLike({ Action: 'BLOCK', BlockResponse: 'NXDOMAIN', Priority: 200 }),
    ],
  });
  network.hasResourceProperties('AWS::Route53Resolver::FirewallDomainList', { Domains: ['*'] });
  network.resourceCountIs('AWS::Route53Resolver::FirewallRuleGroupAssociation', 1);
});

test('containers cannot reach a machine’s credentials, which only work inside the VPC', () => {
  for (const template of [model, host]) {
    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: { MetadataOptions: { HttpTokens: 'required', HttpPutResponseHopLimit: 1 } },
    });
    template.resourceCountIs('AWS::IAM::Role', 0);
  }
  network.resourcePropertiesCountIs('AWS::IAM::Role', { ManagedPolicyArns: Match.anyValue() }, 0);
  const profiles = resources(network, 'AWS::IAM::InstanceProfile');
  assert.equal(profiles.length, 2);
  for (const profile of profiles) {
    const role: string = profile.Properties.Roles[0].Ref;
    const statements = [network, model, host]
      .flatMap((template) => resources(template, 'AWS::IAM::Policy'))
      .filter((policy) => JSON.stringify(policy.Properties.Roles).includes(role))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
    const [deny, ...others] = statements.filter((statement) => statement.Effect === 'Deny');
    assert.deepEqual(others, []);
    assert.deepEqual([deny.Action, deny.Resource], ['*', '*']);
    assert.deepEqual(Object.keys(deny.Condition.StringNotEquals), ['aws:SourceVpc']);
    assert.deepEqual(deny.Condition.Bool, { 'aws:ViaAWSService': 'false' });
    const allowed = statements.filter((statement) => statement.Effect === 'Allow').flatMap((statement) => [statement.Action].flat());
    assert.ok(allowed.length > 0);
    assert.deepEqual(allowed.filter((action: string) => !/^s3:(Get|List)/.test(action)), []);
  }
});

test('ARTEX looks for the model where it runs', () => {
  const address = `10.87.${config.zones.indexOf(modelZone)}.10`;
  const [instance] = resources(model, 'AWS::EC2::Instance');
  assert.equal(instance.Properties.PrivateIpAddress, address);
  const subnets = resources(network, 'AWS::EC2::Subnet').filter((subnet) => subnet.Properties.AvailabilityZone === modelZone);
  assert.deepEqual(subnets.map((subnet) => subnet.Properties.CidrBlock), [address.replace(/10$/, '0/24')]);
  const [template] = resources(host, 'AWS::EC2::LaunchTemplate');
  assert.ok(JSON.stringify(template.Properties.LaunchTemplateData.UserData).includes(`${address}:8000`));
});

test('machines are Spot, price-capped and gone once they stop', () => {
  for (const [template, settings] of [[model, config.model], [host, config.host]] as const) {
    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: {
        InstanceInitiatedShutdownBehavior: 'terminate',
        InstanceMarketOptions: { MarketType: 'spot', SpotOptions: { SpotInstanceType: 'one-time', MaxPrice: String(settings.maxPrice) } },
      },
    });
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: { source: ['aws.ec2'], detail: { state: ['terminated'], 'instance-id': [Match.anyValue()] } },
    });
  }
});

test('a machine is removed after the longest session, even if it hangs', () => {
  const [rule] = resources(network, 'AWS::Events::Rule');
  const watched = rule.Properties.EventPattern.detail['stack-id'].map(({ prefix }: { prefix: string }) => prefix.split('/').at(-2));
  assert.deepEqual(watched.sort(), [hostStack.stackName, modelStack.stackName].sort());
  assert.match(JSON.stringify(rule.Properties.Targets), new RegExp(`${config.maxHours * 3600}`));
});

test('data is encrypted and survives deleting the stacks', () => {
  data.allResources('AWS::EC2::Volume', { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
  data.allResourcesProperties('AWS::EC2::Volume', { Encrypted: true, AvailabilityZone: config.host.zone });
  assert.equal(dataStack.terminationProtection, true);
});

test('every model file is pinned, and none of them is code', () => {
  const lines = readFileSync(`${__dirname}/../model/files.sha256`, 'utf8').trim().split('\n');
  assert.ok(lines.some((line) => line.endsWith('.safetensors')));
  for (const line of lines) assert.match(line, /^[0-9a-f]{64} {2}[\w./-]+\.(safetensors|json|jinja|txt|model)$/);
});
