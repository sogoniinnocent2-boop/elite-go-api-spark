process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const { checkEliteDriverOnlineEligibility } = require('../dist/services/driverOnlineEligibility');
const { getDriverDiscs, isCompleteOperatingDisc } = require('../dist/services/discService');

async function main() {
  const uid = process.argv[2] || 'IdGfSiiAH4IGUeJI3NK2bq7e3ZlJ';
  const eligibility = await checkEliteDriverOnlineEligibility(uid);
  const discs = await getDriverDiscs(uid);
  console.log(
    JSON.stringify(
      {
        uid,
        eligibility,
        discs: discs.map((d) => ({
          discId: d.discId,
          discNumber: d.discNumber,
          status: d.status,
          expiresAt: d.expiresAt,
          complete: isCompleteOperatingDisc(d),
        })),
      },
      null,
      2
    )
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
