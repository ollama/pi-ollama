import {constants} from 'node:fs';
import {access, readFile, realpath, writeFile} from 'node:fs/promises';

export default async function registerScopedEdit(pi) {
  const {createEditToolDefinition} = await import(process.env.PI_SMOKE_PI_MODULE);
  const file = await realpath(process.env.PI_SMOKE_EDIT_FILE);
  async function fixturePath(path) {
    if (await realpath(path) !== file) throw new Error('Edit only the smoke test scratch file.');
    return file;
  }

  // Use Pi's edit tool with file operations scoped to the generated fixture.
  pi.registerTool(createEditToolDefinition(process.cwd(), {operations: {
    access: async path => access(await fixturePath(path), constants.R_OK | constants.W_OK),
    readFile: async path => readFile(await fixturePath(path)),
    writeFile: async (path, content) => writeFile(await fixturePath(path), content, 'utf8'),
  }}));
  pi.on('session_start', () => pi.setActiveTools(['edit']));
}
