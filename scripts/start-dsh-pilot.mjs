import { dshModelConfig } from '../dist/agent/dsh/config.js';
process.env.AGENT_RUNTIME = 'dsh';
process.env.AIOPS_AWS_MODE = 'mock';
dshModelConfig();
await import('../dist/server.js');
