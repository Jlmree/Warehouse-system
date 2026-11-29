# Changelog

## [Unreleased]

### Groot scherm
- Op een breed scherm (vanaf 1100 pixels) staat het menu links, in groepen: Werk, Voorraad en Beheer. Op een laptop valt er niets meer van het menu af.
- Pagina's gebruiken de hele breedte, tot 1600 pixels.
- Overzicht in twee kolommen: links wat je moet doen, rechts de voorraad, force elements en laatste mutaties.
- Artikelen: een kolom per force element met voorraad / norm (rood onder de norm, groen op norm), plus Locaties en Totaal. Klik op een kolomkop om te sorteren.
- Locaties: de boom staat links en de gekozen plek rechts, zonder van pagina te wisselen.
- Artikel, Scannen en Telling in twee kolommen.
- Sneltoets: met / ga je naar het zoek- of scanveld.
- Op de telefoon blijft alles zoals het was.

## [0.1.0] - 2026-11-29

Eerste versie van het magazijnsysteem: een zelf-gehoste webapp (Docker) om bij te houden hoeveel er van elk artikel is en waar het ligt. Scannen gaat met de camera van de telefoon of met een losse USB- of Bluetooth-scanner.

### Basis
- Artikelen met artikelnummer (11 cijfers, begint met 1000, 10000, 2000 of 20000; een afwijkend nummer geeft een waarschuwing), benaming, eenheid en optioneel volgen per serienummer.
- Locaties in lagen: ruimte, stelling, plank, palletbox, kast, vak. Meerdere planken in één keer aanmaken.
- Elke locatie, elk artikel, elk serienummer en elke ontvanger heeft een eigen QR-code (L00001, A00001, S00001, P00001).
- QR-labels als PDF: A4-stickervellen of een labelprinter (rol), ook heel klein.
- Gebruikers met rollen: admin, beheerder, gebruiker en lezer. Per gebruiker in te stellen in welke force elements iemand mag werken.
- Historie van elke mutatie, met filters op soort en force element.
- Excel-import met voorbeeld vooraf, en Excel-export (artikelen, voorraad per locatie, per force element, serienummers, locaties, historie).
- Dagelijkse back-up van de database en een back-up downloaden als admin.
- Werkt op telefoon en pc. Via https (poort 8443, eigen certificaat) mag de telefooncamera scannen.

### Scannen en mutaties
- Ontvangen, verplaatsen, uitgeven en tellen met stappen: artikel scannen, daarna de plek scannen of kiezen uit een keuzelijst met zoeken.
- Eerst een plek scannen: die wordt voorgesteld bij de volgende acties.
- Je kunt nooit meer uitgeven of verplaatsen dan er ligt: je krijgt een melding en Bevestigen gaat uit.
- Bij een telling blijft de camera aan. Een label dat in beeld blijft, telt één keer.

### Force elements
- Een force element is een set materiaal die bij elkaar hoort. Voorraad en serienummers horen per regel bij een force element, zodat hetzelfde artikel in meerdere sets kan liggen, ook op dezelfde plank.
- Overdragen aan een ander force element, en force elements naast elkaar vergelijken.
- **Norm per force element**: wat een set van een artikel hoort te hebben. Het overzicht toont wat onder de norm is, en de vergelijking zet elk force element tegen de norm.
- **Beheerder per force element**: die ontvangt zendingen van andere force elements en mag eigen plekken aanmaken en wijzigen, maar niet waar materiaal van een ander force element ligt.
- Uitgeven aan een ander force element zet het materiaal op *Onderweg*. De beheerder van dat force element doet *Ontvangen* (op een eigen plek) of *Afwijzen* (terug naar de afzender), allebei met een optionele opmerking.
- De afzender ziet afgewezen zendingen op het overzicht.
- Een gebruiker met een eigen force element ziet bovenaan *Mijn force element*. Eigen stellingen staan bovenaan de keuzelijsten.
- Je krijgt een waarschuwing als je iets op een plank legt waar materiaal van een ander force element ligt.

### Ontvangers
- Personen, ploegen, eenheden en force elements waaraan je uitgeeft, elk met een eigen QR-code. Scan of kies de ontvanger bij Uitgeven, of scan eerst de ontvanger en daarna de artikelen.
- Per ontvanger zie je wat die in bezit heeft.
- **Retour**: wat zonder serienummer is uitgegeven, neem je terug van de ontvanger. Een uitgegeven serienummer komt retour door het te ontvangen.

### Tellingen
- Telronde voor het hele magazijn of één stelling of kast, eventueel voor één force element.
- Per plek: plek scannen, elk product scannen (elke scan telt 1 op) en *Plek klaar*. Pas dan telt wat niet gescand is als 0.
- Je ziet direct wat klopt, wat meer of minder is, en welke serienummers niet gevonden of op een andere plek liggen.
- Excel-lijst per telling met de tabbladen Telling, Serienummers, Plekken en Info.
- De voorraad verandert pas als de magazijnbeheerder op *Verschillen verwerken* drukt.
- Direct tellen (de voorraad meteen aanpassen) mogen alleen de magazijnbeheerder en de beheerder van dat force element.

### Demo
- Browser-demo in één HTML-bestand met voorbeelddata (`npm run build:demo`). De live camera werkt daar niet: gebruik *Foto* of typ een code.
