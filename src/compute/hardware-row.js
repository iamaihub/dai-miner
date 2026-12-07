import { createRequire } from 'node:module';

const { selectHardwareRow, readHardwareReport } = createRequire(import.meta.url)('./hardware-row.cjs');

export { selectHardwareRow, readHardwareReport };
