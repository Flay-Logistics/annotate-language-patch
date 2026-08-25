# annotate-language-patch — istruzioni in italiano

> Versione completa, con tutte le misure e le motivazioni: **[README.md](README.md)** (inglese).

## Il problema

[Annotate](https://xannotate.com) trascrive **sempre in inglese**. Se parli italiano non ottieni
una trascrizione imprecisa: ottieni **inglese inventato**, fonetico.

> **Detto:** «Buongiorno, sono il responsabile della Acme Sistemi. Oggi controlliamo il motore
> della pompa e le misure dei pezzi in produzione.»
>
> **Scritto da Annotate:** `Bonjour nó, Sonuíl-Réspon sabile de laac mesistemí, Ajíkontroliamo moteur de la pompile mesuré de patein pruducione.`

Causa: il modello Whisper incorporato è `Xenova/whisper-tiny.en`, **solo inglese**, e l'app non
passa mai il parametro `language`. Nell'app non c'è nessuna impostazione per cambiarlo.

## La cura, in due pezzi

Puoi prenderne uno solo o tutti e due.

### 1. Solo la lingua — nessuna dipendenza

Chiudi Annotate, poi:

```bash
node patch-asr.mjs --engine wasm --language italian
```

Riapri Annotate. Ora scrive in italiano. Alla prima registrazione scarica il modello
multilingua (~291 MB, una volta sola).

### 2. Con il motore whisper.cpp sulla GPU — molto meglio

Installa il servizio (Homebrew + modello da 574 MB, una volta sola):

```bash
./whisper-service/install.sh --language it --prompt "i nomi di casa tua: prodotti, sigle, nomi propri"
```

Poi, con Annotate **chiusa**:

```bash
node patch-asr.mjs --language italian --menu-label "Trascrizione GPU (whisper.cpp)"
```

Riapri Annotate.

## Quanto cambia davvero

Stesse frasi italiane, stesso rumore da microfono:

Detto: «Il pacco numero quarantasette **è fuori misura, l'ordine va rifatto**.»

| motore | cosa è uscito | tempo |
|---|---|---|
| `whisper-tiny.en` (di fabbrica) | «Thank you very much. Thank you very much.» | — |
| `whisper-tiny` multilingua | «il fatto numero 47 e tu a rimisura, l'ordine varie fatto» | ~1× |
| `whisper-base` multilingua | «Il fatto numero 47 è tua rimisura, l'orgine va rifatto» | ~2× |
| `whisper-small` nell'app | «Il pacco numero 47 è fuori misura, l'ordine va rifatto» | ~6× — sfonda il timeout di 45 s |
| **whisper.cpp `large-v3-turbo`** | **«Il pacco numero 47 è fuori misura, l'ordine va rifatto»** | **0,66 s** |

## L'interruttore nel menù

Con il motore whisper.cpp, nel menù dell'icona di Annotate in barra di stato compare una spunta,
subito sopra «Quit Annotate»:

> ☑︎ **Trascrizione GPU (whisper.cpp)**

- **Spunta tolta** → il servizio si ferma, GPU e ~750 MB di RAM liberi. Annotate **continua a
  trascrivere**, con il modello di riserva.
- **Spunta rimessa** → riparte, pronto in ~10 secondi.

La scelta resta anche dopo il riavvio del Mac.

## Il `--prompt` conviene metterlo, ma non fa miracoli

Orienta whisper.cpp verso le parole di casa tua: nomi di prodotti, sigle, nomi propri. Su quattro
nomi di marca inventati apposta difficili, in italiano rumoroso, ne ha corretto **uno**
(«Belmarc» → «Velmax»), due sono rimasti sbagliati e uno era già giusto anche senza. Mettilo, ma
non contarci.

## Tornare indietro

```bash
node patch-asr.mjs --restore
```

```bash
./whisper-service/uninstall.sh --purge
```

## Dopo un aggiornamento di Annotate

L'aggiornamento sostituisce `app.asar` e la patch sparisce: torna l'inglese. Non è un guasto.
Rilancia lo stesso comando, con Annotate chiusa. Lo script cerca il codice **dal contenuto**, non
dal nome del file (che cambia a ogni build), quindi regge i nuovi aggiornamenti. Se la struttura
cambiasse troppo, **si ferma con un errore chiaro senza toccare niente**.

## Cosa viene toccato, e cosa no

**Toccato**: solo `Annotate.app/Contents/Resources/app.asar` (due pezzi di codice), più — se
scegli il motore GPU — un servizio in `~/Library/LaunchAgents/` e il modello in
`~/Library/Application Support/annotate-whisper/`.

**Non toccato**: `Info.plist`, la firma del codice, la UI, il branding, le tue registrazioni, la
licenza e i log in `~/Library/Application Support/Annotate/`.

I permessi di macOS (microfono, registrazione schermo, accessibilità) **restano quelli di prima**:
la firma dell'eseguibile non viene modificata. `codesign --verify` segnalerà «a sealed resource is
missing or invalid» — è atteso e innocuo.

## Altre lingue

`--language` vuole il **nome inglese** della lingua (`italian`, `german`, `spanish`, `french`,
`portuguese`, `dutch`, `polish`, `japanese`, …): sono le 99 lingue di Whisper.
`install.sh --language` vuole invece il **codice a due lettere** (`it`, `de`, `es`, …).

## Licenza

MIT. In questo repository **non c'è nessuna riga di codice di Annotate**. Non è ufficiale e non è
approvato dagli autori dell'app.
