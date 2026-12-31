/** Everything about this deployment that is meant to be changed. */
export interface ArtexConfig {
  readonly region: string;
  /** The region's zones. The GPU machine goes to the cheapest one that has a machine free. */
  readonly zones: string[];
  /** AWS's own prefix list for S3 in the region. */
  readonly s3PrefixList: string;
  /** Runs ARTEX. The data volume is in the same zone, so this zone cannot change later. */
  readonly host: MachineConfig & { readonly zone: string };
  /** Runs the AI model. After changing the model: npm run model:pin && npm run model */
  readonly model: MachineConfig & ModelConfig;
  readonly dataVolumeGiB: number;
  /** Each machine is removed after this many hours, whatever it is doing. */
  readonly maxHours: number;
  /** Runs OWASP Juice Shop as a practice target. Without it ARTEX has nothing it can reach. */
  readonly lab: boolean;
}

export interface MachineConfig {
  readonly instanceType: string;
  /** The most to pay in USD per hour. If the Spot price goes higher, AWS takes the machine back. */
  readonly maxPrice: number;
  /** The machine ends itself after this long without use. */
  readonly idleMinutes: number;
}

export interface ModelConfig {
  /** The name ARTEX shows. */
  readonly name: string;
  /** Hugging Face repository and the exact commit to use. model/files.sha256 pins its files. */
  readonly repository: string;
  readonly revision: string;
  /** Container image of the model server, by digest. */
  readonly server: string;
  readonly serverArguments: string[];
}

export const config: ArtexConfig = {
  region: 'us-west-2',
  zones: ['us-west-2a', 'us-west-2b', 'us-west-2c', 'us-west-2d'],
  s3PrefixList: 'pl-68a54001',
  host: { instanceType: 'm6a.large', zone: 'us-west-2a', maxPrice: 0.09, idleMinutes: 60 },
  model: {
    instanceType: 'g7e.2xlarge', // 96 GB of GPU memory
    maxPrice: 2,
    idleMinutes: 30,
    name: 'qwen4-35b-a3b',
    repository: 'Qwen/Qwen4-35B-A3B-FP8',
    revision: '96ea0a8503cae69ab63ba4710bce595e50d2998e',
    server: 'vllm/vllm-openai@sha256:690e6f539ad5745f0637f6eb0aff180733778e80c3a15fbed66952b131456aa2', // v0.36.0
    serverArguments: [
      // The plain tokenizer and template, instead of the Python code that comes with the model.
      '--tokenizer-mode=hf',
      '--tokenizer=/model/tokenizer-compat',
      '--language-model-only',
      // ARTEX assumes 200,000 tokens unless a profile in its settings says otherwise.
      '--max-model-len=262144',
      '--max-num-seqs=16',
      '--enable-auto-tool-choice',
      '--tool-call-parser=qwen4',
      '--reasoning-parser=qwen4',
      '--enable-prompt-tokens-details',
      // From the vLLM recipe for this model on this GPU.
      '--kv-cache-dtype=nvfp4',
      '--attention-config.indexer_kv_dtype=fp8',
      '--no-enable-flashinfer-autotune',
      '--speculative-config={"method":"mtp","num_speculative_tokens":3,"index_share_for_mtp_iteration":true}',
    ],
  },
  dataVolumeGiB: 10,
  maxHours: 12,
  lab: true,
};
