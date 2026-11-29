# Warehouse-system

Zelf-gehoste webapp voor magazijnbeheer. Hij houdt bij **hoeveel** er van elk artikel is en **waar** het ligt. Elk artikel, elke locatie en elk stuk met serienummer krijgt een eigen QR-code. Je scant met de camera van je telefoon of met een losse USB- of Bluetooth-scanner.

Huidige versie: **0.1.0**. Zie [CHANGELOG.md](CHANGELOG.md) voor wat er in elke versie zit.

## Wat zit erin

- **Artikelen**: artikelnummer, benaming, eenheid en minimumvoorraad. Een artikel is óf bulkvoorraad (aantallen per locatie) óf wordt **per serienummer** gevolgd.
- **Force elements**: een set materiaal die bij elkaar hoort. Hetzelfde artikel kan in meerdere force elements liggen (bijvoorbeeld drie identieke groepen in één loods); de voorraad en elk serienummer horen bij één force element. Je ziet per artikel en per plank welk force element het is, kunt materiaal *overdragen* aan een ander force element, en kunt groepen naast elkaar **vergelijken** om te zien wat er ergens mist.
- **Locaties als boomstructuur**: bijvoorbeeld `Stelling A › Plank 3 › Palletbox 2` of `Kast 1 › Plank 2`. In één keer maak je *Plank 1 t/m 6* aan.
- **Scannen**: scan een artikel en kies daarna **Ontvangen**, **Verplaatsen**, **Uitgeven** of **Tellen**. De app vraagt dan om de locatie te scannen. Scan je eerst een locatie, dan zie je wat daar ligt.
- **Ontvangers**: personen, ploegen of eenheden waaraan je uitgeeft, elk met een eigen QR-code (`P00001`). Bij *Uitgeven* scan je die of kies je uit een lijst. Scan je eerst een ontvanger, dan worden de volgende artikelen aan die ontvanger uitgegeven. Per ontvanger zie je wat die in bezit heeft. Elk force element is vanzelf ook een ontvanger: uitgeven aan een ander force element zet het materiaal bij dat force element op de plek *Onderweg*, zodat het in de vergelijking blijft meetellen. De beheerder van dat force element ziet het op het overzicht onder *Te ontvangen* en legt het met *Ontvangen* op een eigen plek, of stuurt het met *Afwijzen* terug naar de plek waar het vandaan kwam. Bij allebei kan een korte opmerking, die in de historie komt.
- **Historie**: elke mutatie wordt bewaard, met wie, wanneer, van waar naar waar en hoeveel.
- **Minimumvoorraad**: op het overzicht zie je welke artikelen onder het minimum zitten.
- **Tellingen** (telronde): kies wat je telt (het hele magazijn, een stelling of kast, eventueel één force element), scan per plek de plek en daarna elk product (elke scan telt 1 op, aantallen zijn ook aan te passen) en de serienummer-labels. Je ziet meteen wat klopt, wat meer of minder is en welke plekken nog niet geteld zijn. Download het resultaat als Excel (tabbladen Telling, Serienummers, Plekken en Info). De voorraad verandert pas als de magazijnbeheerder op *Verschillen verwerken* drukt.
- **Norm per force element**: per artikel stel je in wat elke set hoort te hebben. Het overzicht toont wat onder de norm is (eigen force element bovenaan) en de vergelijking zet elk force element tegen de norm.
- **Retour**: wat zonder serienummer aan iemand is uitgegeven, neem je terug met *Retour* (ontvanger scannen of kiezen); het gaat dan van diens lijst af. Een uitgegeven serienummer komt retour door het te ontvangen.
- **Direct tellen** (voorraad meteen aanpassen) mag de magazijnbeheerder en de beheerder van dat force element. Anderen tellen via *Tellingen*; daar tik je per plek op *Plek klaar* en pas dan telt wat niet gescand is als 0.
- **Excel-import** met een voorbeeld vooraf, en **Excel-export** van voorraad, een overzicht per force element, serienummers, locaties en historie.
- **QR-labels als PDF**: kleine stickers op A4-vellen (65, 40, 24 of 84 per vel) of één label per pagina voor een labelprinter. Al gebruikte stickers op een vel kun je overslaan.
- **Gebruikers met rollen**: admin, beheerder, gebruiker (scannen/muteren) en lezer (alleen kijken).
- **Dagelijkse back-up** van de database, en een back-up die je kunt downloaden.

## Installeren op een server of NAS (Docker)

Je hebt een machine in je netwerk met Docker nodig, zoals een Synology/QNAP-NAS, een Raspberry Pi 4/5 of een oude pc met Linux.

```bash
git clone https://github.com/Jlmree/Warehouse-system.git
cd Warehouse-system
# Pas in docker-compose.yml TLS_HOSTS aan naar het IP-adres van je server
docker compose up -d --build
```

Open daarna in een browser:

- `http://<ip-van-server>:8080` voor pc's
- `https://<ip-van-server>:8443` op de **telefoon**, want de camera werkt alleen via https

De eerste keer maak je het **admin-account** aan. Daarna kun je onder *Gebruikers* collega's toevoegen.

**Synology Container Manager**: maak een *Project* aan, kies de map met deze repo en gebruik de `docker-compose.yml`.

### Waarom https en die waarschuwing?

Browsers geven alleen via https toegang tot de camera. De app maakt zelf een certificaat aan (in `data/tls/`). Omdat dat niet door een officiële partij is uitgegeven, toont de telefoon één keer de waarschuwing *"verbinding is niet privé"*. Kies **Geavanceerd → Toch doorgaan**. Het verkeer blijft gewoon versleuteld en binnen je eigen netwerk.

Heb je al een eigen certificaat of een reverse proxy (bijvoorbeeld de Synology-reverse-proxy of Caddy)? Zet dan `TLS_KEY` en `TLS_CERT` naar je eigen bestanden, of zet `HTTPS=0` en laat de proxy https doen.

Werkt https niet? Dan kun je op de scanpagina nog steeds de knop **Foto** gebruiken: je maakt een foto van de QR-code en de app leest hem uit.

**Tip**: zet de app op je telefoon via *Deel → Zet op beginscherm*. Dan opent hij als een gewone app.

## Eerste keer vullen

1. **Locaties aanmaken** (*Locaties → + Nieuwe locatie*): bijvoorbeeld *Stelling A* en dan *+ Meerdere* voor Plank 1–6. Doe hetzelfde voor kasten en palletboxen.
2. **Excel importeren** (*Import/export*). Herkende kolommen, in willekeurige volgorde:

   | Kolom | Verplicht | Opmerking |
   |---|---|---|
   | Artikelnummer | ja | Dubbele nummers worden samengevoegd. Als getal of als tekst, ook met spaties of punten. Nummers die niet 11 cijfers zijn of niet met 1000/2000 beginnen, krijgen een waarschuwing (zie `ARTICLE_NUMBER_PATTERN`) |
   | Benaming | | |
   | Force element | | Bij welke groep de voorraad of het serienummer van deze rij hoort. Hetzelfde artikel mag op meerdere rijen met een ander force element staan. Nieuwe force elements worden aangemaakt |
   | Serienummer | | Eén per rij, of meerdere gescheiden door `,` of `;`. Het artikel wordt dan per stuk gevolgd |
   | Aantal | | Alleen voor bulk. Zonder deze kolom telt elke rij als 1 |
   | Locatie | | Pad zoals `Stelling A / Plank 3`. Ontbrekende locaties worden aangemaakt. Leeg = *Nog in te delen* |
   | Minimum | | Minimumvoorraad voor meldingen |

   Je ziet eerst een **voorbeeld** met meldingen. Pas na **Importeren** wordt er iets opgeslagen. Een voorbeeldbestand kun je in de app downloaden.
3. **Labels printen**: bij *Locaties* via *Alle labels*, bij *Artikelen* via *Labels* (alles, een force element, of een selectie) en bij een artikel met serienummers via *Serie-labels*. Print de PDF op **100% / werkelijke grootte**.
4. **Inruimen**: alles zonder locatie staat in *Nog in te delen*. Scan het artikel, kies **Verplaatsen** en scan het label van de plank of box.

## Scanners

- **Telefoon**: open *Scannen* en tik op *Camera*. De camera blijft aan, zodat je achter elkaar artikel en locatie kunt scannen.
- **USB- of Bluetooth-scanner** (toetsenbord-modus/HID): werkt zonder instellen. De scanner "typt" de code met een Enter erachter. Dat werkt in het zoekveld op de scanpagina, maar ook elders in de app: je springt dan direct naar die code.
- QR-codes bevatten korte codes (`A00012` = artikel, `L00003` = locatie, `S00045` = serienummer). Daardoor werken ze ook met scanners op een ander toetsenbord-layout. Je kunt ook het artikelnummer of serienummer zelf intypen of scannen, bijvoorbeeld een bestaande barcode van de fabrikant.

## Rollen

| Rol | Mag |
|---|---|
| lezer | Alles bekijken, export downloaden, labels printen |
| gebruiker | + ontvangen, verplaatsen, uitgeven, tellen |
| beheerder | + artikelen en locaties beheren, Excel-import, serienummers afschrijven |
| admin | + gebruikers beheren, artikelen verwijderen, database-back-up |

Per gebruiker kun je bovendien aanvinken **in welke force elements** iemand mag ontvangen, verplaatsen, uitgeven en tellen. Niets aangevinkt betekent: alle force elements. Bekijken mag altijd alles; de server weigert mutaties buiten de eigen force elements.

Elk force element kan één **beheerder** hebben (in te stellen bij *Force elements* → ✏️; geen alleen-lezen gebruiker). De beheerder:

- ontvangt materiaal dat een ander force element naar dit force element stuurt (plek *Onderweg*). Heeft een force element geen beheerder, dan mag iedereen met rechten op dat force element het ontvangen;
- mag locaties aanmaken, hernoemen, verplaatsen en verwijderen, behalve waar materiaal van een ander force element ligt. Dat blijft voor de magazijnbeheerder.

## Back-ups

- Elke dag komt er automatisch een kopie in `data/backups/`. De laatste 14 blijven bewaard (instelbaar met `BACKUP_KEEP`).
- Een admin kan onder *Import/export* een back-up downloaden.
- Alles staat in de map `data/`. Kopieer die map naar een andere schijf of NAS-share voor een extra back-up.
- **Terugzetten**: stop de container, vervang `data/warehouse.db` door een back-up (en verwijder `warehouse.db-wal` en `warehouse.db-shm`), en start opnieuw.

## Bijwerken

```bash
git pull
docker compose up -d --build
```

## Instellingen (omgevingsvariabelen)

| Variabele | Standaard | Betekenis |
|---|---|---|
| `DATA_DIR` | `/data` | Database, certificaat en back-ups |
| `HTTP_PORT` | `8080` | Poort voor http |
| `HTTPS_PORT` | `8443` | Poort voor https |
| `HTTPS` | `1` | `0` zet https uit (bijvoorbeeld achter een reverse proxy) |
| `TLS_HOSTS` | | IP-adressen/namen voor het zelf gemaakte certificaat, komma-gescheiden |
| `TLS_KEY`, `TLS_CERT` | | Eigen certificaatbestanden |
| `BACKUP_KEEP` | `14` | Aantal dagelijkse back-ups dat bewaard blijft |
| `ARTICLE_NUMBER_PATTERN` | `^[12]000\d{7}$` | Verwacht formaat van artikelnummers (reguliere expressie). Afwijkende nummers geven een waarschuwing bij import en invoer, maar worden wel opgeslagen. Leeg = geen controle |
| `ARTICLE_NUMBER_HINT` | `11 cijfers, begint met 1000, 10000, 2000 of 20000` | Uitleg van dat formaat in de app |

## Ontwikkelen zonder Docker

Vereist Node.js 22.13 of nieuwer (de app gebruikt de ingebouwde SQLite, dus er zijn geen native modules nodig).

```bash
npm install
npm start      # http://localhost:8080 en https://localhost:8443
npm test
```

Techniek: Node.js + Express, SQLite (`node:sqlite`), een frontend zonder build-stap (`public/`), `html5-qrcode` voor de camera, `pdfkit` + `qrcode` voor labels en `exceljs` voor Excel.

## Browser-demo

`npm run build:demo` maakt `demo/dist/demo.html`: één HTML-bestand waarin de hele app (ook de server-code uit `src/`) in de browser draait, met SQLite in het geheugen en voorbeelddata. Dit is alleen bedoeld om uit te proberen. De gegevens blijven in die ene browser en de live camera werkt er niet (gebruik de knop *Foto*).
