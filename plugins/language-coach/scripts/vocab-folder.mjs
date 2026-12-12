import fs from "node:fs";

/** Swap the folder in: a rename onto a non-empty folder fails, so the old one moves aside first. */
export function replaceFolder(temporary, output) {
  const aside = `${output}.old-${process.pid}`;
  const hadOld = fs.existsSync(output);
  if (hadOld) fs.renameSync(output, aside);
  try {
    fs.renameSync(temporary, output);
  } catch (error) {
    if (hadOld) fs.renameSync(aside, output);
    throw error;
  }
  fs.rmSync(aside, { recursive: true, force: true });
}

/** Stage a fresh folder beside `output`, then swap it in; a failed stage leaves `output` untouched. */
export async function stageAndSwap(output, stage) {
  const temporary = `${output}.tmp-${process.pid}`;
  fs.rmSync(temporary, { recursive: true, force: true });
  fs.mkdirSync(temporary, { recursive: true });
  try {
    await stage(temporary);
    replaceFolder(temporary, output);
  } catch (error) {
    fs.rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}
