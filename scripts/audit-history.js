import { auditHistory } from '../src/history-audit.js';
if (process.argv.length<3) throw new Error('Usage: node scripts/audit-history.js DATABASE [DATABASE...]');
console.log(JSON.stringify(process.argv.slice(2).map(auditHistory),null,2));
