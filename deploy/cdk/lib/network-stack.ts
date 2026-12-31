import { RemovalPolicy, Stack, StackProps, Validations } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as resolver from 'aws-cdk-lib/aws-route53resolver';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import type { ArtexConfig } from './config';

/** The stacks that cost money by the hour. They exist only while ARTEX is in use. */
export const MACHINE_STACKS = { host: 'ArtexHost', model: 'ArtexModel' };
export const MODEL_PORT = 8000;

/**
 * A VPC with no route to the internet: no internet gateway, no NAT and no private endpoints. The
 * only AWS service reachable from inside is S3, read-only and limited to three buckets, and DNS
 * answers only for S3. Everything in this stack is free while nothing runs in it.
 */
export class NetworkStack extends Stack {
  readonly vpc: ec2.Vpc;
  readonly hostSecurityGroup: ec2.SecurityGroup;
  readonly modelSecurityGroup: ec2.SecurityGroup;
  /** The machines' identities. Kept here because creating them would add two minutes to every start. */
  readonly hostProfile: iam.InstanceProfile;
  readonly modelProfile: iam.InstanceProfile;
  readonly resolverIp = '10.87.0.2';
  /** Deletes the stack it is given, after the number of seconds it is given. */
  readonly removal: sfn.StateMachine;
  private readonly config: ArtexConfig;

  constructor(scope: Construct, id: string, props: StackProps & { config: ArtexConfig; modelBucket: s3.IBucket }) {
    super(scope, id, props);
    const { config, modelBucket } = props;
    this.config = config;

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.87.0.0/16'), // must not overlap Docker's 172.20.0.0/14 or 172.31.254.0/29
      availabilityZones: config.zones,
      natGateways: 0,
      restrictDefaultSecurityGroup: false, // would add a Lambda function; nothing uses that group
      subnetConfiguration: [{ name: 'private', cidrMask: 24, subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });

    const group = (name: string, description: string) =>
      new ec2.SecurityGroup(this, name, { vpc: this.vpc, description, allowAllOutbound: false });
    this.hostSecurityGroup = group('HostSecurityGroup', 'ARTEX host');
    this.modelSecurityGroup = group('ModelSecurityGroup', 'AI model server');
    const tunnel = group('TunnelSecurityGroup', 'Operator access');
    const allow = (from: ec2.SecurityGroup, to: ec2.SecurityGroup, port: number, why: string) => {
      from.addEgressRule(to, ec2.Port.tcp(port), why);
      to.addIngressRule(from, ec2.Port.tcp(port), why);
    };
    allow(tunnel, this.hostSecurityGroup, 22, 'Operator to ARTEX host');
    allow(this.hostSecurityGroup, this.modelSecurityGroup, MODEL_PORT, 'ARTEX host to AI model');
    for (const from of [this.hostSecurityGroup, this.modelSecurityGroup]) {
      from.addEgressRule(ec2.Peer.prefixList(config.s3PrefixList), ec2.Port.tcp(443), 'S3 through the gateway endpoint');
    }

    this.hostProfile = this.machineProfile('Host');
    this.modelProfile = this.machineProfile('Model');
    modelBucket.grantRead(this.modelProfile.role!);

    // The way in: SSH through AWS's own service, which checks IAM permissions first.
    new ec2.CfnInstanceConnectEndpoint(this, 'Tunnel', {
      subnetId: this.subnet(config.host.zone).subnetId,
      securityGroupIds: [tunnel.securityGroupId],
      preserveClientIp: false,
    });

    this.addS3(modelBucket);
    this.addDnsFirewall();
    this.vpc.addFlowLog('FlowLog', {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(this.logGroup('FlowLogs', '/artex/vpc-flow')),
    });
    this.removal = this.addRemoval(config.maxHours);
  }

  subnet(zone: string): ec2.ISubnet {
    return this.vpc.isolatedSubnets[this.zoneIndex(zone)];
  }

  /** The model server's fixed address when it runs in this zone. */
  modelIp(zone: string) {
    return `10.87.${this.zoneIndex(zone)}.10`;
  }

  private zoneIndex(zone: string) {
    const index = this.config.zones.indexOf(zone);
    if (index < 0) throw new Error(`${zone} is not one of the zones in lib/config.ts`);
    return index;
  }

  /** Credentials that work only inside this VPC. Containers on the machines cannot get them at all. */
  private machineProfile(name: string) {
    const role = new iam.Role(this, `${name}Role`, { assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com') });
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        actions: ['*'],
        resources: ['*'],
        // S3 decrypts files with the caller's permissions, and that request does not come from the VPC.
        conditions: { StringNotEquals: { 'aws:SourceVpc': this.vpc.vpcId }, Bool: { 'aws:ViaAWSService': 'false' } },
      }),
    );
    Validations.of(role).acknowledge({
      id: 'AwsSolutions-IAM5',
      reason: 'The wildcards are the deny statement and the files in the model bucket.',
    });
    return new iam.InstanceProfile(this, `${name}Profile`, { role });
  }

  private addS3(modelBucket: s3.IBucket) {
    const s3 = this.vpc.addGatewayEndpoint('S3Endpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 });
    const read = (actions: string[], resources: string[], conditions?: Record<string, unknown>) =>
      s3.addToPolicy(new iam.PolicyStatement({ principals: [new iam.AnyPrincipal()], actions, resources, conditions }));
    // Only this account's credentials work here, so a key from elsewhere cannot be used to signal out.
    const ownAccount = { StringEquals: { 'aws:PrincipalAccount': this.account } };
    read(['s3:GetObject'], [`arn:aws:s3:::cdk-hnb659fds-assets-${this.account}-${this.region}/*`], ownAccount);
    read(['s3:GetObject', 's3:ListBucket'], [modelBucket.bucketArn, modelBucket.arnForObjects('*')], ownAccount);
    read(['s3:GetObject'], [`arn:aws:s3:::al2023-repos-${this.region}-de612dc2/*`]); // Amazon Linux packages
  }

  private addDnsFirewall() {
    const allowed = new resolver.CfnFirewallDomainList(this, 'AllowedNames', {
      domains: [
        `*.s3.${this.region}.amazonaws.com`,
        `*.s3.dualstack.${this.region}.amazonaws.com`,
        `*.${this.region}.compute.internal`,
      ],
    });
    const everything = new resolver.CfnFirewallDomainList(this, 'AllNames', { domains: ['*'] });
    const rules = new resolver.CfnFirewallRuleGroup(this, 'DnsFirewall', {
      firewallRules: [
        {
          priority: 100,
          action: 'ALLOW',
          firewallDomainListId: allowed.attrId,
          firewallDomainRedirectionAction: 'TRUST_REDIRECTION_DOMAIN',
        },
        { priority: 200, action: 'BLOCK', blockResponse: 'NXDOMAIN', firewallDomainListId: everything.attrId },
      ],
    });
    new resolver.CfnFirewallRuleGroupAssociation(this, 'DnsFirewallAssociation', {
      firewallRuleGroupId: rules.attrId,
      priority: 101,
      vpcId: this.vpc.vpcId,
    });

    const queryLog = new resolver.CfnResolverQueryLoggingConfig(this, 'DnsQueryLog', {
      destinationArn: this.logGroup('DnsQueries', '/aws/vendedlogs/artex-dns').logGroupArn,
    });
    new resolver.CfnResolverQueryLoggingConfigAssociation(this, 'DnsQueryLogAssociation', {
      resolverQueryLogConfigId: queryLog.attrId,
      resourceId: this.vpc.vpcId,
    });
  }

  /** A stopped machine leaves its stack behind, and `cdk deploy` would then see nothing to start. */
  private addRemoval(maxHours: number) {
    const stacks = Object.values(MACHINE_STACKS).map((name) => `arn:aws:cloudformation:${this.region}:${this.account}:stack/${name}/`);
    const removal = new sfn.StateMachine(this, 'Removal', {
      definitionBody: sfn.DefinitionBody.fromChainable(
        new sfn.Wait(this, 'Delay', { time: sfn.WaitTime.secondsPath('$.seconds') }).next(
          new tasks.CallAwsService(this, 'DeleteStack', {
            service: 'cloudformation',
            action: 'deleteStack',
            parameters: { StackName: sfn.JsonPath.stringAt('$.stack') },
            iamResources: stacks.map((prefix) => `${prefix}*`),
          }),
        ),
      ),
    });
    // Outside the machines, so it also ends one that hangs.
    new events.Rule(this, 'LongestSession', {
      description: 'Removes a machine a fixed time after it was started',
      eventPattern: {
        source: ['aws.cloudformation'],
        detailType: ['CloudFormation Stack Status Change'],
        detail: { 'stack-id': stacks.map((prefix) => ({ prefix })), 'status-details': { status: ['CREATE_IN_PROGRESS'] } },
      },
      targets: [
        new targets.SfnStateMachine(removal, {
          input: events.RuleTargetInput.fromObject({
            stack: events.EventField.fromPath('$.detail.stack-id'),
            seconds: maxHours * 3600,
          }),
        }),
      ],
    });
    const accept = (id: string, reason: string) => Validations.of(removal).acknowledge({ id, reason });
    accept('AwsSolutions-SF1', 'Two steps; a failure shows in the execution history.');
    accept('AwsSolutions-SF2', 'Two steps; nothing to trace.');
    accept('AwsSolutions-IAM5', 'The wildcard is the unique part of each stack ID.');
    return removal;
  }

  private logGroup(id: string, logGroupName: string) {
    return new logs.LogGroup(this, id, {
      logGroupName,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
  }
}
