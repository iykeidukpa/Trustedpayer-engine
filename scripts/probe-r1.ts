import {
  escalateTier2,
  escalateTier3,
  openDispute,
  payArbitrationFee,
  sessions,
  uploadEvidence,
} from '../tests/helpers/fixtures.js';

async function main() {
  console.log('1 sessions');
  const s = await sessions();
  console.log('2 open');
  const d = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 80_000 });
  console.log('3 escalate t2', d.disputeId);
  await escalateTier2(d.disputeId, s.buyer.accessToken);
  console.log('4 escalate t3');
  await escalateTier3(d.disputeId, s.buyer.accessToken, 'nicarb');
  console.log('5 pay fee');
  await payArbitrationFee(d.disputeId, s.buyer.accessToken);
  console.log('6 evidence');
  await uploadEvidence(d.disputeId, s.buyer.accessToken);
  console.log('DONE', d.disputeId);
}

main().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
