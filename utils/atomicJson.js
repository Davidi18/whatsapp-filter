const fs = require('node:fs/promises');
const path = require('node:path');

// Serialize snapshots for one file. Never expose a partially written JSON file.
function createJsonWriter(filePath) {
  let pending = Promise.resolve();
  return value => {
    const snapshot = JSON.stringify(value, null, 2);
    const write = pending.then(async () => {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath + '.tmp', snapshot, { mode: 0o600 });
      await fs.rename(filePath + '.tmp', filePath);
    });
    pending = write.catch(() => {});
    return write;
  };
}

module.exports = { createJsonWriter };
