import type { LegalSection } from "../../legal-document-body";
import { contactEmail } from "../operator-details";

export const unlimitedAutoRenewalSection: LegalSection = {
  heading: "16. Automatické obnovování neomezeného členství",
  body: [
    "16.1 Automatické obnovování může zvolit jen Klient, který si kupuje neomezené členství pro sebe. Smlouva pak trvá na dobu neurčitou bez dalšího minimálního závazku. Každé období trvá 30 kalendářních dnů podle pražského času. Bez obnovení končí přístup uplynutím zaplaceného období.",
    <>
      16.2 Aktuální nabídku členství, zahrnuté služby a ceny najde Klient v{" "}
      <a
        className="text-burned-orange underline underline-offset-4"
        href="/cs-CZ/pricing"
        hrefLang="cs-CZ"
      >
        ceníku
      </a>
      . Pro obnovení platí částka uvedená v souhrnu objednávky za každé další
      období včetně zvolených pravidelných doplňků. Změna ceníku sama o sobě
      tuto částku nemění. Slevy platí jen pro první období. Je-li první období
      zdarma, automatické obnovování nelze zvolit.
    </>,
    "16.3 Při objednávce Klient zaplatí první období. Před odesláním objednávky uvidí zvolené služby, začátek členství, první platbu, částku za obnovení a datum další platby. Za každé další období Poskytovatel účtuje sjednanou částku na začátku období. Podnikatelům vystaví za každé zaplacené obnovení fakturu podle uložených údajů. Pro příští fakturu je třeba údaje upravit před 00:00 pražského času v den obnovení.",
    "16.4 Automatické obnovování vyžaduje samostatný výslovný souhlas Klienta s tím, aby Poskytovatel až do zrušení obnovování účtoval z karty sjednanou částku každých 30 kalendářních dnů. E-mailem Klient obdrží přijaté VOP, potvrzení souhlasu, částky, termíny plateb a postup zrušení.",
    "16.5 Sedm kalendářních dnů před každou plánovanou platbou Poskytovatel e-mailem připomene její datum a částku, další období členství a lhůtu pro zrušení. Připojí přímý odkaz na správu obnovování. Připomínka nezávisí na souhlasu s marketingem.",
    <>
      16.6 Klient může obnovování zdarma zrušit ve svém účtu nebo jednoznačným
      oznámením na{" "}
      <a
        className="text-burned-orange underline underline-offset-4"
        href={`mailto:${contactEmail}`}
      >
        {contactEmail}
      </a>
      . Pro zrušení nejbližšího obnovení musí Klient zrušení v účtu odeslat nebo
      Poskytovatel e-mail obdržet před 00:00 pražského času v den obnovení.
      Zrušení je účinné okamžikem odeslání v účtu nebo doručení e-mailu.
      Smazáním účtu se obnovování ihned ruší. Poskytovatel zrušení bez
      zbytečného odkladu potvrdí a další platby neúčtuje. Přístup trvá do konce
      zaplaceného období. Pokud i přes včasné zrušení platba proběhne,
      Poskytovatel nové období zruší a bez zbytečného odkladu vrátí celou
      platbu.
    </>,
    "16.7 Před platbou Poskytovatel zajistí kapacitu na celé další období. Nemůže-li zajistit sjednanou službu nebo konkrétní vyhrazené místo, dohodne s Klientem náhradu, nebo obnovování bez platby ukončí. Jiná cena, změna pravidelných doplňků nebo podstatná změna služby vyžaduje před platbou nový souhlas Klienta. Koupí-li si Klient pro sebe nebo dostane-li darem jiné neomezené členství platné v den obnovení, původní obnovování končí. Balíčky vstupů ani dárky pro jiné osoby je neovlivní. Případné duplicitní obnovení Poskytovatel zruší a bez zbytečného odkladu vrátí celou platbu. Nové členství se obnovuje jen se samostatným souhlasem při objednávce.",
    "16.8 Pokud se platba za obnovení nezdaří, Poskytovatel ji automaticky neopakuje. Klienta o tom informuje a nabídne mu novou objednávku. Bez další úhrady přístup skončí uplynutím zaplaceného období. Klient může v účtu změnit kartu bez zrušení obnovování. Do potvrzení změny v účtu se používá dosavadní karta. Pro nejbližší obnovení musí být změna potvrzena před 00:00 pražského času v den obnovení. Změna karty nemění sjednanou částku ani datum obnovení.",
    "16.9 Právo Spotřebitele odstoupit od smlouvy a vypořádání platby upravuje článek 9. Platným odstoupením od smlouvy končí i automatické obnovování.",
  ],
};
