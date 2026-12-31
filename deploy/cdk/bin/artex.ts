import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { App, Tags, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { config } from '../lib/config';
import { DataStack } from '../lib/data-stack';
import { HostStack } from '../lib/host-stack';
import { ModelStack } from '../lib/model-stack';
import { MACHINE_STACKS, NetworkStack } from '../lib/network-stack';

const build = path.join(__dirname, '..', 'build');
if (!existsSync(path.join(build, 'images.id'))) throw new Error('Run "npm run build" first.');
const images = {
  path: path.join(build, 'images.tar.zst'),
  hash: readFileSync(path.join(build, 'images.id'), 'utf8').trim(),
};

// Uploads files from where they are. CDK would first copy them, and the images are 2 GB.
const app = new App({ context: { 'aws:cdk:disable-asset-staging': true } });
const modelZone: string = app.node.tryGetContext('modelZone') ?? config.zones[0]; // scripts/start.sh picks it
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: config.region };

const data = new DataStack(app, 'ArtexData', { env, config });
const network = new NetworkStack(app, 'ArtexNetwork', { env, config, modelBucket: data.modelBucket });
new ModelStack(app, MACHINE_STACKS.model, { env, config, network, data, modelZone });
new HostStack(app, MACHINE_STACKS.host, { env, config, network, data, modelZone, images });

Tags.of(app).add('Project', 'artex');
Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
