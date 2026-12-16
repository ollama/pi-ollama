import {constants} from 'node:fs';
import {access, readFile, realpath, writeFile} from 'node:fs/promises';

export default async function registerScopedFileTool(pi) {
  const tool = process.env.PI_SMOKE_FILE_TOOL;
  if (tool !== 'read' && tool !== 'edit') throw new Error('Expected the smoke test read or edit tool.');
  const edit = tool === 'edit';
  const {createEditToolDefinition, createReadToolDefinition} = await import(process.env.PI_SMOKE_PI_MODULE);
  const file = await realpath(process.env.PI_SMOKE_FILE);
  async function fixturePath(path) {
    if (await realpath(path).catch(() => undefined) !== file) {
      throw new Error(`Use ${tool} only on the smoke test scratch file.`);
    }
    return file;
  }

  const operations = {
    access: async path => access(await fixturePath(path), edit ? constants.R_OK | constants.W_OK : constants.R_OK),
    readFile: async path => readFile(await fixturePath(path)),
  };
  pi.registerTool(edit
    ? createEditToolDefinition(process.cwd(), {operations: {...operations,
      writeFile: async (path, content) => writeFile(await fixturePath(path), content, 'utf8')}})
    : createReadToolDefinition(process.cwd(), {operations}));
  pi.on('session_start', () => pi.setActiveTools([tool]));
}
