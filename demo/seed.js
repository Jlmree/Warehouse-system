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

  const articles = [
    // [artikelnummer, benaming, force element, eenheid, minimum, serienummers?, [[locatie, aantal]] of [[locatie, [serienummers]]]]
    ['4010-0012', 'Verlengkabel 25 m', 'Groep A', 'st', 6, false, [['Stelling A/Plank 1', 4], ['Stelling B/Plank 2', 3]]],
    ['4010-0031', 'Kabelhaspel 50 m', 'Groep A', 'st', 2, false, [['Stelling A/Plank 2', 3]]],
    ['4020-0105', 'Spanband 5 m', 'Groep A', 'st', 20, false, [['Stelling B/Plank 1/Palletbox 1', 24], ['Stelling A/Plank 3', 8]]],
    ['4020-0110', 'Dekzeil 4 × 6 m', 'Groep B', 'st', 4, false, [['Stelling B/Plank 1/Palletbox 2', 3]]],
    ['4030-0007', 'Werklamp LED', 'Groep B', 'st', 4, false, [['Stelling A/Plank 4', 5], ['Kast 2/Plank 1', 2]]],
    ['4030-0019', 'Zaklamp', 'Groep B', 'st', 10, false, [['Kast 1/Plank 1', 12]]],
    ['4040-0002', 'Batterij AA (doos 24)', 'Werkplaats', 'doos', 5, false, [['Kast 1/Plank 2', 7]]],
    ['4050-0044', 'Veiligheidshelm', 'Groep A', 'st', 10, false, [['Stelling A/Plank 3', 9]]],
    ['4050-0047', 'Werkhandschoenen (paar)', 'Groep A', 'paar', 25, false, [['Kast 1/Plank 3', 30], ['Kast 2/Plank 2', 10]]],
    ['4060-0003', 'Afzetlint (rol)', 'Groep B', 'rol', 5, false, [['Kast 2/Plank 2', 6]]],
    ['4060-0011', 'Verkeerspion', 'Groep B', 'st', 0, false, [['Stelling B/Plank 3', 16]]],
    ['4070-0001', 'EHBO-koffer', 'Werkplaats', 'st', 2, false, [['Kast 1/Plank 1', 2]]],
    ['5010-0200', 'Accuboormachine 18V', 'Werkplaats', 'st', 0, true, [['Kast 2/Plank 1', ['BM18-20431', 'BM18-20432', 'BM18-20587']]]],
    ['5020-0310', 'Portofoon', 'Groep A', 'st', 4, true, [['Kast 1/Plank 2', ['PF-118204', 'PF-118205', 'PF-118219']], ['Kast 2/Plank 1', ['PF-118230']]]],
    ['5030-0015', 'Brandblusser 6 kg', 'Werkplaats', 'st', 0, true, [['Stelling A/Plank 1', ['BB6-7781', 'BB6-7782']]]],
    ['5040-0008', 'Aggregaat 2 kVA', 'Groep B', 'st', 0, true, [['Stelling B/Plank 1/Palletbox 2', ['AG2-0091']]]],
  ];

  const ids = {};
  for (const [nr, name, fe, unit, min, serial, stock] of articles) {
    const { id } = await call('POST', '/articles', { article_number: nr, name, force_element: fe, unit, min_stock: min, serial_tracked: serial });
    ids[nr] = id;
    for (const [where, what] of stock) {
      if (serial) await call('POST', '/actions/receive', { articleId: id, locationId: loc[where], serials: what });
      else await call('POST', '/actions/receive', { articleId: id, locationId: loc[where], quantity: what });
    }
  }

  // Een paar mutaties zodat de historie niet leeg is.
  await call('POST', '/actions/issue', { articleId: ids['4030-0019'], fromLocationId: loc['Kast 1/Plank 1'], quantity: 4, issuedTo: 'Ploeg 2' });
  await call('POST', '/actions/move', { articleId: ids['4020-0105'], fromLocationId: loc['Stelling A/Plank 3'], toLocationId: loc['Stelling A/Plank 2'], quantity: 3 });
  const radio = await call('GET', `/articles/${ids['5020-0310']}`);
  await call('POST', '/actions/issue', { serialItemId: radio.serials.find((s) => s.serial_number === 'PF-118205').id, issuedTo: 'J. de Vries' });
  await call('POST', '/actions/count', { articleId: ids['4050-0044'], locationId: loc['Stelling A/Plank 3'], countedQuantity: 8, note: 'Maandtelling' });
}

module.exports = { seed };
