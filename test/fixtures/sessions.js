import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentSession, DefaultResourceLoader, SessionManager } from '@earendil-works/pi-coding-agent';
import providerProxy from '../../src/extension.js';

// Like in-process subagents, each session has its own extension instance and
// ModelRegistry facade, but registrations go into the same ModelRuntime.
export async function startSession(t, dir, modelRuntime, model = modelRuntime.getModel('local', 'sample'), extensions = []) {
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, noExtensions: true, extensionFactories: [...extensions, providerProxy],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, modelRuntime, resourceLoader, model,
    sessionManager: SessionManager.inMemory(dir), noTools: true,
  });
  let closed = false;
  function dispose() {
    closed = true;
    session.dispose();
  }
  async function close() {
    if (closed) return;
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    dispose();
  }
  t.after(close);
  await session.bindExtensions({});
  return { session, close, dispose };
}

export async function agentDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-shared-runtime-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}
