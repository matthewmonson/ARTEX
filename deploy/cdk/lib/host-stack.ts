import * as path from 'node:path';
import { AssetHashType, CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import { Construct } from 'constructs';
import type { ArtexConfig } from './config';
import type { DataStack } from './data-stack';
import { Machine } from './machine';
import { MODEL_PORT, type NetworkStack } from './network-stack';

const CDK_DIR = path.join(__dirname, '..');

/** The machine that runs ARTEX and the practice target. */
export class HostStack extends Stack {
  constructor(
    scope: Construct,
    id: string,
    props: StackProps & {
      config: ArtexConfig;
      network: NetworkStack;
      data: DataStack;
      /** The zone the AI model runs in, which decides its address. */
      modelZone: string;
      /** Archive of all container images, and a name that changes when they do. */
      images: { path: string; hash: string };
    },
  ) {
    super(scope, id, props);
    const { config, network, data } = props;

    const { userData, instanceId } = new Machine(this, 'Host', {
      network,
      machine: config.host,
      zone: config.host.zone,
      securityGroup: network.hostSecurityGroup,
      instanceProfile: network.hostProfile,
      image: '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-6.18-x86_64',
      diskGiB: 30,
      dataVolume: data.volume,
    });
    new CfnOutput(this, 'InstanceId', { value: instanceId });
    new CfnOutput(this, 'ModelZone', { value: props.modelZone });

    const bundle = new s3assets.Asset(this, 'HostFiles', {
      path: path.join(CDK_DIR, 'host'),
      exclude: ['fetch-packages.sh', 'packages.sha256'],
    });
    const compose = new s3assets.Asset(this, 'ComposeFile', { path: path.join(CDK_DIR, '..', '..', 'docker-compose.yml') });
    const images = new s3assets.Asset(this, 'Images', {
      path: props.images.path,
      assetHash: props.images.hash,
      assetHashType: AssetHashType.CUSTOM,
    });
    new iam.Policy(this, 'ReadFiles', {
      roles: [network.hostProfile.role!],
      statements: [
        new iam.PolicyStatement({
          actions: ['s3:GetObject'],
          resources: [bundle, compose, images].map((asset) => asset.bucket.arnForObjects(asset.s3ObjectKey)),
        }),
      ],
    });

    const settings = {
      AWS_REGION: this.region,
      VOLUME_ID: data.volume.volumeId,
      IMAGES: images.s3ObjectUrl,
      RESOLVER: network.resolverIp,
      MODEL_NAME: config.model.name,
      MODEL_ADDR: `${network.modelIp(props.modelZone)}:${MODEL_PORT}`,
      LAB_IP: config.lab ? '172.31.254.2' : '',
      IDLE_MINUTES: String(config.host.idleMinutes),
    };
    userData.addCommands(
      'set -euo pipefail',
      `export AWS_DEFAULT_REGION=${this.region}`,
      'install -d -m 700 /opt/artex && cd /opt/artex',
      `aws s3 cp --only-show-errors ${bundle.s3ObjectUrl} bundle.zip`,
      `aws s3 cp --only-show-errors ${compose.s3ObjectUrl} docker-compose.yml`,
      'python3 -m zipfile -e bundle.zip . && rm bundle.zip && chmod +x *.sh',
      "cat > host.env <<'EOF'",
      ...Object.entries(settings).map(([name, value]) => `${name}="${value}"`),
      'EOF',
      'install -m 644 *.service /etc/systemd/system/',
      'systemctl enable --now --no-block artex-idle.service artex.service',
    );
  }
}
