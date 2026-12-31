# ARTEX on AWS, isolated, with its own AI model

A CDK app that runs ARTEX and an open AI model in a private network with no route to the internet.
Nothing is sent to an AI provider. Whatever a task does, it can reach only the targets you add
here. Out of the box that is one practice target, OWASP Juice Shop.

| Stack | Contents | Exists |
|---|---|---|
| `ArtexData` | ARTEX's data volume with daily backups, and the model's files | always |
| `ArtexNetwork` | Private network, DNS allow-list, traffic logs, automatic removal of idle machines | always |
| `ArtexHost` | One small machine: ARTEX, PostgreSQL and Juice Shop, all in containers | while in use |
| `ArtexModel` | One GPU machine: the AI model in a [vLLM](https://docs.vllm.ai) container | while in use |

## What keeps it contained

- **No internet.** The network has no internet or NAT gateway, and nothing has a public address.
- **S3 is the only AWS service in reach**, read-only and limited to three buckets. DNS answers
  only for S3, so lookups cannot carry data out.
- **The model is sealed off too.** Its machine accepts requests only from the ARTEX machine, on one
  port. Its files are pinned by hash, and the Python code that comes with the model is left out.
- **Credentials are useless elsewhere.** The machines' roles can only read this deployment's files,
  only from inside this network, and containers cannot obtain them.
- **Two filters on every task.** ARTEX's own proxy enforces the task's scope. A firewall on the
  host then blocks everything except your targets, even if that scope is wrong.
- **It checks itself.** On every start, `host/selftest.sh` tries to break out from inside
  containers. If anything answers that should not, ARTEX is stopped.
- **You connect through a private tunnel** that AWS opens only for someone with IAM permission.

What remains: ARTEX, the task containers and the practice target share one Linux kernel. A kernel
exploit could reach ARTEX's own data, though it would still have no way out to the internet. Every
start uses the newest patched Amazon Linux image. For separate kernels, use the Helm chart in
`deploy/helm` on EKS.

## What it costs

In Oregon, about **$2.40 a month** when it is off: $0.80 for the 10 GB data volume, about $1.50 for
the model's 68 GB of files, and a few cents for backups, logs and ARTEX's own images.

While it runs, about $0.05 an hour for ARTEX, plus the GPU machine's Spot price. In December 2026
that was **$0.34 an hour** in the cheapest zone and $1.63 to $2.20 in the others. AWS's own estimate
is that the cheapest zone is unlikely to have a machine free. `npm start` tries the zones from
cheapest to dearest and never pays more than `model.maxPrice` in `lib/config.ts`, which is $2.

Four things keep a forgotten machine from running up a bill:

- The GPU machine ends itself after 30 minutes without use, and the ARTEX machine after 60.
- AWS removes both after 12 hours, even if they hang.
- Neither keeps running if its Spot price rises above its limit.
- A GPU machine that fails to start ends itself.

Spot machines can be taken back by AWS at any time. A running task is then interrupted, but ARTEX's
data is safe. Run `npm start` again to continue.

## Before you start

- Node.js 22 or later, Docker, OpenSSH and the AWS CLI. About 15 GB of free disk space.
- Administrator credentials for an AWS account, ideally one used for nothing else.
- **A GPU quota.** New accounts have none. In the region you will use, open Service Quotas →
  Amazon EC2 → *All G and VT Spot Instance Requests* and request `8`. AWS can take from a few
  minutes to a few days.

## Set up, once

```sh
cd deploy/cdk
export AWS_PROFILE=your-profile
npm ci
npm test
npm run build                                       # container images, on this computer
npx cdk bootstrap aws://YOUR_ACCOUNT_ID/us-west-2
npm run setup                                       # the two permanent stacks
npm run model                                       # copies the model into your storage
```

## Use it

```sh
npm start          # starts both machines and connects; the model takes longest, about 10 minutes
npm run connect    # connects again
npm stop           # removes both machines now; your data stays
```

Open <http://localhost:8787>. The first time, enter the setup token that `npm start` prints and
choose a password. After that, sign in as `ARTEX`.

Press Ctrl-C to disconnect. ARTEX keeps running until it has been idle for 60 minutes or you run
`npm stop`. The model's machine ends after 30 minutes without use, and `npm start` brings it back.

If the model fails to start, `npm start` prints the reason. Its machine stays for five more minutes,
and until then `npm run model:log` shows its console.

### Run a task on the practice target

Create a task for `http://172.31.254.2:3000` and add `172.31.254.2` to its scope.

### Add a real target

Nothing outside the network is reachable, on purpose. Adding a target means giving the network a
route to it, allowing its range in the host's security group and adding the range to `TARGET_CIDRS`
in `lib/host-stack.ts`. Add only systems you have written permission to test.

## Change things

Settings are in `lib/config.ts`. Run `npm stop` first, and `npm start` afterwards.

- **ARTEX itself:** pull or edit, then `npm run build`. Every version you start leaves a 2.2 GB
  archive in the CDK bucket, about $0.05 a month each. While ARTEX is running,
  `npx cdk gc --unstable=gc --type=s3` deletes the ones it no longer uses.
- **The model:** set `repository`, `revision` and `serverArguments`, then `npm run model:pin`,
  `npm run setup` and `npm run model`. The previous model is deleted.
- **The price limit:** `model.maxPrice`. At $1, only the cheapest zone qualifies. Raise it if AWS
  has no GPU machine free within the limit.
- **Another region:** change `region`, `zones`, the ARTEX machine's `zone` and `s3PrefixList` before
  the first setup, and check that the region offers both machine types.

## Data

Everything ARTEX saves is on the data volume, including its database and encryption key. AWS Backup
keeps a copy of each of the last 7 days. ARTEX's own record of every connection that a task's proxy
allowed or refused is there as well. Network-level logs are in CloudWatch: `/artex/vpc-flow` and
`/aws/vendedlogs/artex-dns`.

## Remove

`npm stop` removes everything that costs money by the hour. To remove the rest, turn off
termination protection on `ArtexData`, empty its model bucket, and run
`npx cdk destroy ArtexNetwork ArtexData`. The data volume and its backups are kept until you delete
them by hand.
