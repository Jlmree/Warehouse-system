'use strict';
// Voorbeelddata voor de demo: een paar stellingen, kasten en artikelen.

async function seed(fetchFn) {
  const call = async (method, url, body) => {
    const r = await fetchFn('/api' + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await r.json();
    if (!r.ok) throw new Error(`${url}: ${data.error}`);
    return data;
  };

  await call('POST', '/setup', { username: 'demo', password: 'demo1234', displayName: 'Demo' });

  const loc = {};
  const addLoc = async (name, type, parent) => {
    const { id } = await call('POST', '/locations', { name, type, parent_id: parent ? loc[parent] : null });
    loc[parent ? `${parent}/${name}` : name] = id;
    return id;
  };
  const addRange = async (parent, prefix, n, type) => {
    for (let i = 1; i <= n; i++) await addLoc(`${prefix} ${i}`, type, parent);
  };

  await addLoc('Stelling A', 'stelling');
  await addRange('Stelling A', 'Plank', 4, 'plank');
  await addLoc('Stelling B', 'stelling');
  await addRange('Stelling B', 'Plank', 3, 'plank');
  await addRange('Stelling B/Plank 1', 'Palletbox', 2, 'palletbox');
  await addLoc('Kast 1', 'kast');
  await addRange('Kast 1', 'Plank', 3, 'plank');
  await addLoc('Kast 2', 'kast');
  await addRange('Kast 2', 'Plank', 2, 'plank');

  // Ontvangers: aan wie wordt uitgegeven (met eigen QR-code P00001 t/m P00006; force elements krijgen daarna P00007 t/m P00009)
  for (const [name, kind] of [['Ploeg 1', 'ploeg'], ['Ploeg 2', 'ploeg'], ['Ploeg 3', 'ploeg'], ['J. de Vries', 'persoon'], ['P. Jansen', 'persoon'], ['Werkplaats', 'overig']]) {
    await call('POST', '/recipients', { name, kind });
  }

  // Drie identieke sets materiaal (force elements), elk in eigen stelling of kast.
  const fe = {};
  for (const name of ['FE Alpha', 'FE Bravo', 'FE Charlie']) fe[name] = (await call('POST', '/force-elements', { name })).id;
  const slots = {
    'FE Alpha': ['Stelling A/Plank 1', 'Stelling A/Plank 2', 'Stelling A/Plank 3', 'Stelling A/Plank 4'],
    'FE Bravo': ['Stelling B/Plank 1/Palletbox 1', 'Stelling B/Plank 1/Palletbox 2', 'Stelling B/Plank 2', 'Stelling B/Plank 3'],
    'FE Charlie': ['Kast 1/Plank 1', 'Kast 1/Plank 2', 'Kast 1/Plank 3', 'Kast 2/Plank 1'],
  };
  // [artikelnummer, benaming, eenheid, minimum (totaal), serienummers?, aantal per set, plek in de set]
  const set = [
    ['10000400012', 'Verlengkabel 25 m', 'st', 9, false, 4, 0],
    ['10000400031', 'Kabelhaspel 50 m', 'st', 3, false, 2, 0],
    ['10000400105', 'Spanband 5 m', 'st', 45, false, 20, 1],
    ['10000400110', 'Dekzeil 4 × 6 m', 'st', 6, false, 3, 1],
    ['10000400007', 'Werklamp LED', 'st', 6, false, 3, 2],
    ['10000400019', 'Zaklamp', 'st', 15, false, 8, 2],
    ['10000400044', 'Veiligheidshelm', 'st', 24, false, 10, 3],
    ['10000400047', 'Werkhandschoenen (paar)', 'paar', 30, false, 15, 3],
    ['10000400011', 'Verkeerspion', 'st', 0, false, 6, 3],
    ['20000500310', 'Portofoon', 'st', 6, true, 3, 2],
    ['20000500008', 'Aggregaat 2 kVA', 'st', 0, true, 1, 1],
  ];
  // Kleine afwijkingen, zodat de vergelijking iets laat zien
  const deviation = { 'FE Bravo|10000400105': -2, 'FE Charlie|10000400044': -1 };
  const ids = {};
  for (const [nr, name, unit, min, serial] of set) {
    // Norm per force element: elke set hoort hetzelfde te hebben
    const per = set.find((x) => x[0] === nr)[5];
    ids[nr] = (await call('POST', '/articles', { article_number: nr, name, unit, min_stock: 0, serial_tracked: serial, norms: Object.fromEntries(Object.values(fe).map((id) => [id, per])) })).id;
  }
  let sn = 0;
  for (const [feName, places] of Object.entries(slots)) {
    for (const [nr, name, , , serial, qty, slot] of set) {
      const where = loc[places[slot]];
      if (serial) {
        const pre = name.slice(0, 2).toUpperCase();
        const list = Array.from({ length: qty }, () => `${pre}-${118200 + ++sn}`);
        await call('POST', '/actions/receive', { articleId: ids[nr], locationId: where, feId: fe[feName], serials: list });
      } else {
        await call('POST', '/actions/receive', { articleId: ids[nr], locationId: where, feId: fe[feName], quantity: qty + (deviation[`${feName}|${nr}`] || 0) });
      }
    }
  }
  // Gedeeld werkplaatsmateriaal zonder force element
  for (const [nr, name, unit, min, qty] of [['10000400002', 'Batterij AA (doos 24)', 'doos', 5, 7], ['10000400001', 'EHBO-koffer', 'st', 2, 2], ['10000400003', 'Afzetlint (rol)', 'rol', 5, 6]]) {
    ids[nr] = (await call('POST', '/articles', { article_number: nr, name, unit, min_stock: min })).id;
    await call('POST', '/actions/receive', { articleId: ids[nr], locationId: loc['Kast 2/Plank 2'], quantity: qty });
  }

  // Een paar mutaties zodat de historie niet leeg is.
  await call('POST', '/actions/issue', { articleId: ids['10000400019'], fromLocationId: loc['Kast 1/Plank 3'], feId: fe['FE Charlie'], quantity: 2, issuedTo: 'Ploeg 2' });
  await call('POST', '/actions/move', { articleId: ids['10000400105'], fromLocationId: loc['Stelling A/Plank 2'], feId: fe['FE Alpha'], toLocationId: loc['Stelling A/Plank 3'], quantity: 5 });
  const radio = await call('GET', `/articles/${ids['20000500310']}`);
  await call('POST', '/actions/issue', { serialItemId: radio.serials.find((s) => s.fe_id === fe['FE Charlie']).id, issuedTo: 'J. de Vries' });
  await call('POST', '/actions/count', { articleId: ids['10000400047'], locationId: loc['Stelling A/Plank 4'], feId: fe['FE Alpha'], countedQuantity: 14, note: 'Maandtelling' });

  // Elk force element heeft een eigen beheerder (wachtwoord demo1234)
  for (const [username, displayName, feName] of [['alpha', 'Beheerder Alpha', 'FE Alpha'], ['bravo', 'Beheerder Bravo', 'FE Bravo'], ['charlie', 'Beheerder Charlie', 'FE Charlie']]) {
    const { id } = await call('POST', '/users', { username, displayName, password: 'demo1234', role: 'gebruiker', feIds: [fe[feName]] });
    await call('PUT', `/force-elements/${fe[feName]}`, { manager_id: id });
  }
  // Alpha stuurt 2 werklampen naar Bravo: die staan onderweg tot de beheerder van Bravo ze ontvangt
  await call('POST', '/actions/issue', { articleId: ids['10000400007'], fromLocationId: loc['Stelling A/Plank 3'], feId: fe['FE Alpha'], quantity: 2, toFeId: fe['FE Bravo'], note: 'Uitgeleend voor oefening' });

  // Een telling die al begonnen is: Plank 1 van Stelling A is geteld (1 kabelhaspel minder dan verwacht)
  const tel = (await call('POST', '/stocktakes', { name: 'Telling Stelling A', locationId: loc['Stelling A'] })).id;
  await call('POST', `/stocktakes/${tel}/count`, { locationId: loc['Stelling A/Plank 1'], articleId: ids['10000400012'], set: 4 });
  await call('POST', `/stocktakes/${tel}/count`, { locationId: loc['Stelling A/Plank 1'], articleId: ids['10000400031'], set: 1 });
  await call('POST', `/stocktakes/${tel}/count`, { locationId: loc['Stelling A/Plank 1'], done: true });
}

module.exports = { seed };
