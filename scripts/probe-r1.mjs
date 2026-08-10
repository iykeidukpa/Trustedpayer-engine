import { sessions, tier3WithInitiatorEvidence } from '../tests/helpers/fixtures.ts';

console.log('sessions...');
const s = await sessions();
console.log('ok', s.buyer.user.email);

console.log('tier3 fixture...');
const ctx = await tier3WithInitiatorEvidence();
console.log('dispute', ctx.disputeId);
process.exit(0);
