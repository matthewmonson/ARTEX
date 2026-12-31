import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import type { ArtexConfig } from './config';
import type { DataStack } from './data-stack';
import { Machine } from './machine';
import { MODEL_PORT, type NetworkStack } from './network-stack';

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * The GPU machine that runs the AI model. Only the ARTEX host can reach it, on one port, and it can
 * reach nothing but its own files in S3. Nobody can log in to it.
 */
export class ModelStack extends Stack {
  constructor(
    scope: Construct,
    id: string,
    props: StackProps & { config: ArtexConfig; network: NetworkStack; data: DataStack; modelZone: string },
  ) {
    super(scope, id, props);
    const { network, data, modelZone } = props;
    const { model } = props.config;

    const { userData, instanceId } = new Machine(this, 'Model', {
      network,
      machine: model,
      zone: modelZone,
      securityGroup: network.modelSecurityGroup,
      instanceProfile: network.modelProfile,
      image: '/aws/service/deeplearning/ami/x86_64/base-oss-nvidia-driver-gpu-amazon-linux-2023/latest/ami-id',
      diskGiB: 75, // the size of that image; the model goes on the machine's own local disk
      privateIp: network.modelIp(modelZone),
    });
    new CfnOutput(this, 'InstanceId', { value: instanceId });
    new CfnOutput(this, 'ModelZone', { value: modelZone });

    const settings = {
      AWS_DEFAULT_REGION: this.region,
      MODEL_FILES: data.modelBucket.s3UrlForObject(data.modelPrefix),
      SERVER_IMAGE: data.modelBucket.s3UrlForObject(data.serverKey),
      MODEL_NAME: model.name,
      MODEL_PORT: String(MODEL_PORT),
      IDLE_MINUTES: String(model.idleMinutes),
    };
    userData.addCommands(
      ...Object.entries(settings).map(([name, value]) => `export ${name}="${value}"`),
      `SERVER_ARGUMENTS=(${model.serverArguments.map(quote).join(' ')})`,
      readFileSync(path.join(__dirname, '..', 'model', 'start.sh'), 'utf8'),
    );
  }
}
