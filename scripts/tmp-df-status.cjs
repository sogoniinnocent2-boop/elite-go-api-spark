const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: 'elitego-staging' });
(async () => {
  const ids = [
    ['trip','Y5gtarMszMpXCkYXYEr5'],
    ['trip','Uxc22oUVlYVQNATATxX7'],
    ['trip','NPWVv23muBDNBxemjgUT'],
    ['elite_send_deliveries','S5vsaS5U9sDRG4oaSc82'],
    ['elite_send_deliveries','4yUtWg2A4N8QTDoSFbw3'],
  ];
  for (const [col,id] of ids) {
    const s = await admin.firestore().collection(col).doc(id).get();
    if (!s.exists) { console.log('MISSING', col, id); continue; }
    const d = s.data();
    console.log(col, id, JSON.stringify({
      status: d.status,
      bookingType: d.bookingType,
      rideProduct: d.rideProduct,
      serviceLine: d.serviceLine,
      shareStatus: d.shareStatus,
      paymentStatus: d.paymentStatus,
      tripCategory: d.tripCategory,
    }));
  }
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});
