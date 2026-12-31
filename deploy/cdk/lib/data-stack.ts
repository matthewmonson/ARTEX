import * as path from 'node:path';
import { Duration, RemovalPolicy, Size, Stack, StackProps, Validations } from 'aws-cdk-lib';
import * as backup from 'aws-cdk-lib/aws-backup';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import { Construct } from 'constructs';
import type { ArtexConfig } from './config';

/** What stays while the machines come and go: ARTEX's data and the AI model's files. */
export class DataStack extends Stack {
  /** Database, workspaces, evidence, sign-in keys and skills. */
  readonly volume: ec2.Volume;
  readonly modelBucket: s3.Bucket;
  /** Where the configured model and its server are in that bucket. */
  readonly modelPrefix: string;
  readonly serverKey: string;

  constructor(scope: Construct, id: string, props: StackProps & { config: ArtexConfig }) {
    super(scope, id, { ...props, terminationProtection: true });
    const { config } = props;
    const accept = (construct: Construct, id: string, reason: string) =>
      Validations.of(construct).acknowledge({ id, reason });

    this.volume = new ec2.Volume(this, 'DataVolume', {
      availabilityZone: config.host.zone,
      size: Size.gibibytes(config.dataVolumeGiB),
      volumeType: ec2.EbsDeviceVolumeType.GP3,
      encrypted: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const plan = new backup.BackupPlan(this, 'Backup', {
      backupVault: new backup.BackupVault(this, 'BackupVault'),
      backupPlanRules: [new backup.BackupPlanRule({ ruleName: 'Daily', deleteAfter: Duration.days(7) })],
    });
    plan.addSelection('DataVolumeSelection', {
      resources: [backup.BackupResource.fromArn(`arn:aws:ec2:${this.region}:${this.account}:volume/${this.volume.volumeId}`)],
    });
    accept(this.volume, 'CloudFormation-Validate::W3010', 'A volume must be in the same zone as the host that mounts it.');
    accept(plan, 'AwsSolutions-IAM4', "AWS's own backup role policy.");

    this.modelBucket = new s3.Bucket(this, 'ModelBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      lifecycleRules: [{ abortIncompleteMultipartUploadAfter: Duration.days(1) }],
      removalPolicy: RemovalPolicy.DESTROY, // only public files, which npm run model fetches again
    });
    accept(this.modelBucket, 'AwsSolutions-S1', 'Holds only copies of public files.');

    const { repository, revision, server } = config.model;
    this.modelPrefix = `models/${repository.split('/')[1]}@${revision.slice(0, 12)}`;
    this.serverKey = `servers/${server.split('@sha256:')[1].slice(0, 12)}.tar.zst`;

    // Runs outside ARTEX's network, because that network cannot download anything.
    const files = new s3assets.Asset(this, 'ModelFiles', { path: path.join(__dirname, '..', 'model'), exclude: ['start.sh'] });
    const importer = new codebuild.Project(this, 'ModelImport', {
      projectName: 'artex-model-import',
      description: 'Copies the AI model and its server from the internet to the model bucket',
      source: codebuild.Source.s3({ bucket: files.bucket, path: files.s3ObjectKey }),
      environment: {
        buildImage: codebuild.LinuxBuildImage.AMAZON_LINUX_2023_6,
        computeType: codebuild.ComputeType.SMALL, // the first 100 minutes a month are free
        privileged: true,
      },
      environmentVariables: Object.fromEntries(
        Object.entries({
          BUCKET: this.modelBucket.bucketName,
          MODEL_PREFIX: this.modelPrefix,
          SERVER_KEY: this.serverKey,
          REPOSITORY: repository,
          REVISION: revision,
          SERVER: server,
        }).map(([name, value]) => [name, { value }]),
      ),
      buildSpec: codebuild.BuildSpec.fromObject({ version: '0.2', phases: { build: { commands: ['bash import.sh'] } } }),
      timeout: Duration.hours(2),
      logging: {
        cloudWatch: {
          logGroup: new logs.LogGroup(this, 'ModelImportLogs', {
            logGroupName: '/artex/model-import',
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy: RemovalPolicy.DESTROY,
          }),
        },
      },
    });
    this.modelBucket.grantReadWrite(importer);
    accept(importer, 'AwsSolutions-CB3', 'Docker needs it to fetch the server image. The project runs only this script.');
    accept(importer, 'AwsSolutions-CB4', 'Handles only public files.');
    accept(importer, 'AwsSolutions-IAM5', 'The wildcards are the objects in the model bucket and this project’s own logs and source.');
  }
}
