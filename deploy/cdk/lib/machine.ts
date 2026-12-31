import { Stack, Validations } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import type * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import type { MachineConfig } from './config';
import type { NetworkStack } from './network-stack';

export interface MachineProps {
  readonly network: NetworkStack;
  readonly machine: MachineConfig;
  readonly zone: string;
  readonly securityGroup: ec2.ISecurityGroup;
  readonly instanceProfile: iam.IInstanceProfile;
  /** Public SSM parameter that names the newest system image, so every start is a patched one. */
  readonly image: string;
  readonly diskGiB: number;
  readonly privateIp?: string;
  readonly dataVolume?: ec2.IVolume;
}

/** A Spot machine that exists only while it is needed. Shutting it down deletes it, and its stack with it. */
export class Machine extends Construct {
  readonly userData = ec2.UserData.forLinux();
  readonly instanceId: string;

  constructor(scope: Construct, id: string, props: MachineProps) {
    super(scope, id);
    const { network, machine } = props;

    const template = new ec2.LaunchTemplate(this, 'LaunchTemplate', {
      instanceType: new ec2.InstanceType(machine.instanceType),
      machineImage: ec2.MachineImage.fromSsmParameter(props.image),
      securityGroup: props.securityGroup,
      instanceProfile: props.instanceProfile,
      userData: this.userData,
      // One network hop: containers are two away, so only the machine itself gets credentials.
      httpTokens: ec2.LaunchTemplateHttpTokens.REQUIRED,
      httpPutResponseHopLimit: 1,
      instanceInitiatedShutdownBehavior: ec2.InstanceInitiatedShutdownBehavior.TERMINATE,
      spotOptions: { requestType: ec2.SpotRequestType.ONE_TIME, maxPrice: machine.maxPrice },
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(props.diskGiB, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }),
        },
      ],
    });
    const instance = new ec2.CfnInstance(this, 'Instance', {
      launchTemplate: { launchTemplateId: template.launchTemplateId, version: template.latestVersionNumber },
      subnetId: network.subnet(props.zone).subnetId,
      privateIpAddress: props.privateIp,
      volumes: props.dataVolume && [{ device: '/dev/sdf', volumeId: props.dataVolume.volumeId }],
    });
    this.instanceId = instance.ref;

    new events.Rule(this, 'Stopped', {
      description: 'Removes this stack once its machine is gone',
      eventPattern: {
        source: ['aws.ec2'],
        detailType: ['EC2 Instance State-change Notification'],
        detail: { 'instance-id': [instance.ref], state: ['terminated'] },
      },
      targets: [
        new targets.SfnStateMachine(network.removal, {
          input: events.RuleTargetInput.fromObject({ stack: Stack.of(this).stackId, seconds: 1 }),
        }),
      ],
    });

    const accept = (id: string, reason: string) => Validations.of(this).acknowledge({ id, reason });
    accept('AwsSolutions-EC28', 'The machine lives for hours and is never scaled on its metrics.');
    accept('AwsSolutions-EC29', 'The machine is meant to be deleted; everything worth keeping is in ArtexData.');
  }
}
