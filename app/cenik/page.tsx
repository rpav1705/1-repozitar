"use client";

import { Fragment, useEffect, useState } from "react";
import {
  collection,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  Timestamp,
  writeBatch,
} from "firebase/firestore";
import { AuthGate } from "@/components/AuthGate";
import { AppHeader } from "@/components/AppHeader";
import { AppNav } from "@/components/AppNav";
import { useAuth } from "@/lib/useAuth";
import { useUserRole } from "@/lib/useUserRole";
import { db } from "@/lib/firebase";
import { formatCena } from "@/lib/formatCena";
import { formatLogCas } from "@/lib/formatLogCas";
import {
  CenikSouborVysledek,
  parseCenikPdf,
  ResolvenaCenikPolozka,
  SpornaCenikPolozka,
  vyresitCenikSoubory,
} from "@/lib/pdfCenik";
import { sanitizeDocId } from "@/lib/revizniZpravyFirestore";
import { parseCenikXlsx } from "@/lib/xlsxCenik";
import { useTypRevize } from "@/lib/TypRevizeContext";
import * as XLSX from "xlsx";

const BATCH_SIZE = 500;

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

// Case-insensitive a na diakritice nezávislé porovnání – stejný přístup jako
// fulltextové hledání na dashboardu (viz normalizeSearchText v app/page.tsx).
function normalizeSearchText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/**
 * Vlastní tlačítko pro výběr souboru MÍSTO nativního vzhledu prohlížeče –
 * stejný vzor jako FilePickerButton v app/nahrat/page.tsx (viz komentář tam),
 * jen zdvojený sem, ať appka nemusí kvůli jedné maličkosti sdílet komponentu
 * napříč dvěma nezávislými stránkami.
 */
function FilePickerButton({
  label,
  onChange,
  selectedText,
}: {
  label: string;
  onChange: (files: FileList | null) => void;
  selectedText: string;
}) {
  return (
    <>
      <label className="cursor-pointer rounded-md bg-navy px-4 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-navy-dark">
        {label}
        <input
          type="file"
          accept="application/pdf,.xls,.xlsx"
          multiple
          onChange={(e) => onChange(e.target.files)}
          className="hidden"
        />
      </label>
      <span className="text-[13px] text-gray-500">{selectedText}</span>
    </>
  );
}

function pluralizeSoubor(count: number): string {
  if (count === 1) return "soubor";
  if (count >= 2 && count <= 4) return "soubory";
  return "souborů";
}

type UlozenaCenaExisting = {
  cena: number;
  datum_nabidky: Date | null;
};

/**
 * Nahrání jedné nebo víc cenových nabídek (PDF) a uložení do kolekce
 * "cenik" – logika výběru ceny za jedno číslo zařízení (nejnovější nabídka
 * vyhrává, sporné případy appka vůbec neuloží) je v lib/pdfCenik.ts
 * (vyresitCenikSoubory), appka tady jen parsuje soubory a zobrazuje náhled.
 */
function CenikUpload({ onUlozeno }: { onUlozeno: () => void }) {
  const { kolekce } = useTypRevize();
  const [files, setFiles] = useState<File[]>([]);
  const [status, setStatus] = useState<"idle" | "parsing" | "parsed" | "saving" | "saved" | "error">("idle");
  const [error, setError] = useState("");
  const [pripraveno, setPripraveno] = useState<ResolvenaCenikPolozka[]>([]);
  const [sporne, setSporne] = useState<SpornaCenikPolozka[]>([]);
  const [preskoceno, setPreskoceno] = useState<{ soubor: string; duvod: string }[]>([]);
  const [savedInfo, setSavedInfo] = useState<{ ulozeno: number; preskocenoStarsi: number } | null>(null);

  const handleParse = async () => {
    if (files.length === 0) return;
    setStatus("parsing");
    setError("");
    setSavedInfo(null);
    try {
      const soubory: CenikSouborVysledek[] = [];
      const chyby: { soubor: string; duvod: string }[] = [];

      for (const file of files) {
        try {
          const buffer = await file.arrayBuffer();
          // Appka podle přípony souboru pozná, jestli nabídku parsovat jako
          // PDF protokol (parseCenikPdf – čte souřadnice textu ve
          // vizuální tabulce) nebo jako Excel/HTML tabulku (parseCenikXlsx –
          // čte sloupce podle názvu hlavičky, viz lib/xlsxCenik.ts). Obě
          // vracejí stejný tvar výsledku (ParseCenikResult), dál appka s
          // nimi zachází stejně.
          const isXlsx = /\.(xlsx?|xls)$/i.test(file.name);
          const result = isXlsx ? parseCenikXlsx(buffer) : await parseCenikPdf(buffer);
          if (result.polozky.length === 0) {
            chyby.push({ soubor: file.name, duvod: "v souboru se nenašla žádná položka s číslem zařízení a cenou" });
            continue;
          }
          soubory.push({
            soubor: file.name,
            cislo_nabidky: result.cislo_nabidky,
            datum_nabidky: result.datum_nabidky,
            polozky: result.polozky,
          });
        } catch (err) {
          chyby.push({
            soubor: file.name,
            duvod: err instanceof Error ? err.message : "soubor se nepodařilo zpracovat kvůli neznámé chybě",
          });
        }
      }

      const { pripraveno: pripravenoVysledek, sporne: sporneVysledek } = vyresitCenikSoubory(soubory);
      setPripraveno(pripravenoVysledek);
      setSporne(sporneVysledek);
      setPreskoceno(chyby);
      setStatus("parsed");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Soubory se nepodařilo zpracovat kvůli neznámé chybě. Zkus to prosím znovu."
      );
      setStatus("error");
    }
  };

  const handleSave = async () => {
    setError("");
    setStatus("saving");
    try {
      // Existující ceny appka natáhne předem – nová cena z aktuální dávky
      // přepíše starou JEN pokud je z novější nabídky (viz komentář u
      // vyresitCenikSoubory v lib/pdfCenik.ts), ať omylem nahraná stará
      // nabídka nepřepíše mezitím už uloženou novější cenu.
      const existingSnap = await getDocs(collection(db, kolekce.cenik));
      const existing = new Map<string, UlozenaCenaExisting>();
      existingSnap.docs.forEach((d) => {
        const data = d.data();
        existing.set(d.id, {
          cena: typeof data.cena === "number" ? data.cena : 0,
          datum_nabidky: data.datum_nabidky instanceof Timestamp ? data.datum_nabidky.toDate() : null,
        });
      });

      const kUlozeni = pripraveno.filter((p) => {
        const stavajici = existing.get(sanitizeDocId(p.cislo_zarizeni));
        if (!stavajici || !stavajici.datum_nabidky) return true;
        if (!p.datum_nabidky) return false;
        return p.datum_nabidky.getTime() >= stavajici.datum_nabidky.getTime();
      });
      const preskocenoStarsi = pripraveno.length - kUlozeni.length;

      const nahrano = Timestamp.fromDate(new Date());
      for (const skupina of chunk(kUlozeni, BATCH_SIZE)) {
        const batch = writeBatch(db);
        skupina.forEach((p) => {
          const id = sanitizeDocId(p.cislo_zarizeni);
          if (!id) return;
          const ref = doc(db, kolekce.cenik, id);
          batch.set(ref, {
            cislo_zarizeni: p.cislo_zarizeni,
            popis: p.popis,
            cena: p.cena,
            cislo_nabidky: p.cislo_nabidky,
            datum_nabidky: p.datum_nabidky ? Timestamp.fromDate(p.datum_nabidky) : null,
            soubor_nazev: p.soubor_nazev,
            nahrano,
          });
        });
        await batch.commit();
      }

      setSavedInfo({ ulozeno: kUlozeni.length, preskocenoStarsi });
      setStatus("saved");
      onUlozeno();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Uložení se nezdařilo kvůli neznámé chybě. Zkus to prosím znovu.");
      setStatus("error");
    }
  };

  return (
    <div className="overflow-hidden rounded-lg bg-white shadow-sm">
      <div className="bg-navy px-[18px] py-2.5 text-[13px] font-bold text-white">
        Import ceníku z cenové nabídky (PDF / XLS / XLSX)
      </div>
      <div className="flex flex-col gap-4 px-[18px] py-5">
        <p className="text-[12.5px] text-gray-500">
          Nahraj jednu nebo víc cenových nabídek – appka z každé vytáhne číslo zařízení a cenu
          revize u položek, které mají v nabídce vyplněné číslo zařízení (položky bez něj appka
          přeskočí, nemá je s čím spárovat). Podporované formáty: PDF protokol (nabídka ILLKO
          Studio) i tabulka .xls/.xlsx se sloupci Číslo zařízení a Cena (volitelně i Popis, Číslo
          nabídky a Datum nabídky). Pokud se stejné zařízení objeví ve víc nabídkách, použije se
          cena z nejnovější z nich (podle data nabídky).
        </p>

        <div className="flex flex-wrap items-center gap-3">
          <FilePickerButton
            label="Vybrat soubory (.pdf / .xls / .xlsx nabídky)"
            onChange={(fileList) => {
              setFiles(Array.from(fileList ?? []));
              setPripraveno([]);
              setSporne([]);
              setPreskoceno([]);
              setSavedInfo(null);
              setStatus("idle");
            }}
            selectedText={
              files.length > 0 ? `${files.length} ${pluralizeSoubor(files.length)} vybráno` : "Žádné soubory nevybrány"
            }
          />
          <button
            onClick={handleParse}
            disabled={files.length === 0 || status === "parsing"}
            className="rounded-md bg-blue-600 px-4 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {status === "parsing" ? "Zpracovávám…" : "Zpracovat soubory"}
          </button>
        </div>

        {status === "error" && error && (
          <p className="rounded-md bg-red-50 px-3 py-2 text-[12.5px] text-red-600">{error}</p>
        )}

        {preskoceno.length > 0 && (
          <details className="text-[12px] text-gray-500">
            <summary className="cursor-pointer font-semibold text-status-warn">
              Nezpracované soubory ({preskoceno.length})
            </summary>
            <ul className="mt-1 list-inside list-disc">
              {preskoceno.map((s, i) => (
                <li key={i}>
                  {s.soubor}: {s.duvod}
                </li>
              ))}
            </ul>
          </details>
        )}

        {(status === "parsed" || status === "saving" || status === "saved") && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-blue-100 bg-blue-50 px-3 py-2 text-[12.5px] text-blue-700">
              <span>
                Rozpoznáno {pripraveno.length + sporne.length} čísel zařízení: {pripraveno.length} připraveno k
                uložení
                {sporne.length > 0 && `, ${sporne.length} sporných (nebudou uložena, viz níž)`}.
              </span>
              {status !== "saved" && (
                <button
                  onClick={handleSave}
                  disabled={pripraveno.length === 0 || status === "saving"}
                  className="rounded-md bg-accent px-4 py-1.5 text-[12.5px] font-bold tracking-wide text-white transition-colors hover:bg-orange-600 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {status === "saving" ? "Ukládám…" : `Uložit ${pripraveno.length} cen`}
                </button>
              )}
            </div>

            {status === "saved" && savedInfo && (
              <p className="rounded-md bg-green-50 px-3 py-2 text-[12.5px] font-semibold text-status-ok">
                Úspěšně uloženo {savedInfo.ulozeno} cen do ceníku
                {savedInfo.preskocenoStarsi > 0 &&
                  ` (${savedInfo.preskocenoStarsi} přeskočeno – appka už měla uloženou cenu z novější nabídky)`}
                .
              </p>
            )}

            {sporne.length > 0 && (
              <details className="text-[12px] text-gray-500" open>
                <summary className="cursor-pointer font-semibold text-status-overdue">
                  Sporná čísla zařízení ({sporne.length}) – nebyla uložena
                </summary>
                <ul className="mt-1 list-inside list-disc">
                  {sporne.map((s, i) => (
                    <li key={i}>
                      {s.cislo_zarizeni}: {s.duvod}
                    </li>
                  ))}
                </ul>
              </details>
            )}

            {pripraveno.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12.5px]">
                  <thead>
                    <tr className="border-b border-gray-200 text-gray-500">
                      <th className="py-1.5 pr-4 font-semibold">Číslo zařízení</th>
                      <th className="py-1.5 pr-4 font-semibold">Popis</th>
                      <th className="py-1.5 pr-4 font-semibold">Cena</th>
                      <th className="py-1.5 pr-4 font-semibold">Nabídka</th>
                      <th className="py-1.5 pr-4 font-semibold">Soubor</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pripraveno.slice(0, 50).map((p, i) => (
                      <tr key={i} className="border-b border-gray-100">
                        <td className="py-1.5 pr-4">{p.cislo_zarizeni}</td>
                        <td className="py-1.5 pr-4">{p.popis || "—"}</td>
                        <td className="py-1.5 pr-4 font-semibold">{formatCena(p.cena)}</td>
                        <td className="py-1.5 pr-4">
                          {p.cislo_nabidky || "—"}
                          {p.datum_nabidky && ` (${p.datum_nabidky.toLocaleDateString("cs-CZ", { timeZone: "UTC" })})`}
                        </td>
                        <td className="py-1.5 pr-4 text-gray-400">{p.soubor_nazev}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {pripraveno.length > 50 && (
                  <p className="mt-1 text-[11px] text-gray-400">
                    Zobrazeno prvních 50 z {pripraveno.length} položek.
                  </p>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

type CenikRow = {
  id: string;
  cislo_zarizeni: string;
  popis: string;
  cena: number;
  cislo_nabidky: string | null;
  datum_nabidky: Date | null;
  soubor_nazev: string;
  nahrano: Date | null;
};

function useCenik(reloadKey: number) {
  const { kolekce } = useTypRevize();
  const [rows, setRows] = useState<CenikRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;

    async function load() {
      setLoading(true);
      setError("");
      try {
        const snap = await getDocs(query(collection(db, kolekce.cenik), orderBy("cislo_zarizeni", "asc")));
        if (cancelled) return;
        const loaded: CenikRow[] = snap.docs.map((d) => {
          const data = d.data();
          return {
            id: d.id,
            cislo_zarizeni: typeof data.cislo_zarizeni === "string" ? data.cislo_zarizeni : d.id,
            popis: typeof data.popis === "string" ? data.popis : "",
            cena: typeof data.cena === "number" ? data.cena : 0,
            cislo_nabidky: typeof data.cislo_nabidky === "string" ? data.cislo_nabidky : null,
            datum_nabidky: data.datum_nabidky instanceof Timestamp ? data.datum_nabidky.toDate() : null,
            soubor_nazev: typeof data.soubor_nazev === "string" ? data.soubor_nazev : "",
            nahrano: data.nahrano instanceof Timestamp ? data.nahrano.toDate() : null,
          };
        });
        setRows(loaded);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Nepodařilo se načíst ceník. Zkus to prosím znovu.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();
    return () => {
      cancelled = true;
    };
  }, [reloadKey, kolekce]);

  return { rows, loading, error };
}

function CenikPrehled({
  rows,
  loading,
  error,
}: {
  rows: CenikRow[] | null;
  loading: boolean;
  error: string;
}) {
  const [searchText, setSearchText] = useState("");
  // Ceník má tisíce řádků a zabírá celou stránku – ve výchozím stavu je
  // sbalený a rozbalí se kliknutím na záhlaví.
  const [rozbaleno, setRozbaleno] = useState(false);
  const trimmedSearch = searchText.trim();
  const searchNeedle = trimmedSearch ? normalizeSearchText(trimmedSearch) : "";

  const visibleRows = rows
    ? rows.filter(
        (row) =>
          !searchNeedle ||
          normalizeSearchText(row.cislo_zarizeni).includes(searchNeedle) ||
          normalizeSearchText(row.popis).includes(searchNeedle)
      )
    : [];

  return (
    <div className="overflow-hidden rounded-lg bg-white shadow-sm">
      <button
        type="button"
        onClick={() => setRozbaleno((v) => !v)}
        aria-expanded={rozbaleno}
        className="flex w-full cursor-pointer items-center justify-between bg-navy px-[18px] py-2.5 text-left text-[13px] font-bold text-white transition-colors hover:bg-navy-dark"
      >
        <span>
          <span className="mr-2 inline-block w-3 text-[11px]">{rozbaleno ? "▼" : "▶"}</span>
          Ceník
        </span>
        <span className="text-[12px] font-normal text-white/60">
          {rows ? `${visibleRows.length} záznamů` : loading ? "Načítám…" : "0 záznamů"}
          {!rozbaleno && " – klikni pro zobrazení"}
        </span>
      </button>

      {rozbaleno && (
      <>
      <div className="flex flex-wrap items-center gap-3 border-b border-gray-100 px-[18px] py-3">
        <span className="text-[11px] font-bold uppercase tracking-wide text-navy">Vyhledávání:</span>
        <input
          type="text"
          value={searchText}
          onChange={(e) => setSearchText(e.target.value)}
          placeholder="Hledat podle čísla zařízení nebo popisu…"
          className="w-full rounded-md border border-gray-300 bg-white px-3 py-2.5 text-[13px] outline-none focus:border-accent focus:ring-1 focus:ring-accent sm:w-64"
        />
      </div>

      {error && <p className="mx-[18px] my-3 rounded-md bg-red-50 px-3 py-2 text-[12.5px] text-red-600">{error}</p>}

      {loading && (
        <div className="px-[18px] py-10 text-center text-[13px] text-gray-400">Načítám ceník…</div>
      )}

      {!loading && rows && visibleRows.length === 0 && (
        <div className="px-[18px] py-10 text-center text-[13px] text-gray-400">
          {searchNeedle
            ? "Žádné záznamy neodpovídají hledání."
            : "Ceník je zatím prázdný. Nahraj cenovou nabídku (PDF) výš, ať appka ceny naimportuje."}
        </div>
      )}

      {!loading && rows && visibleRows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[12.5px]">
            <thead>
              <tr className="border-b border-gray-200 text-gray-500">
                <th className="py-2 pl-[18px] pr-4 font-semibold">Číslo zařízení</th>
                <th className="py-2 pr-4 font-semibold">Popis</th>
                <th className="py-2 pr-4 font-semibold">Cena</th>
                <th className="py-2 pr-4 font-semibold">Nabídka</th>
                <th className="py-2 pr-[18px] font-semibold">Aktualizováno</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row) => (
                <tr key={row.id} className="border-b border-gray-100">
                  <td className="py-2 pl-[18px] pr-4">{row.cislo_zarizeni}</td>
                  <td className="py-2 pr-4">{row.popis || "—"}</td>
                  <td className="py-2 pr-4 font-semibold">{formatCena(row.cena)}</td>
                  <td className="py-2 pr-4">
                    {row.cislo_nabidky || "—"}
                    {row.datum_nabidky &&
                      ` (${row.datum_nabidky.toLocaleDateString("cs-CZ", { timeZone: "UTC" })})`}
                  </td>
                  <td className="py-2 pr-[18px] text-gray-400">{row.nahrano ? formatLogCas(row.nahrano) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </>
      )}
    </div>
  );
}

// Stejný bezpečnostní strop jako u hlavního přehledu (viz TABLE_LIMIT v
// app/page.tsx) – appka zařízení pro měsíční náklady čte v jednom dotazu.
const PLAN_TABLE_LIMIT = 5000;

type PlanTerminRow = {
  cislo_zarizeni: string;
  popis: string;
  termin: Date;
};

function usePlanTerminy() {
  const { kolekce } = useTypRevize();
  const [rows, setRows] = useState<PlanTerminRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;

    async function load() {
      setLoading(true);
      setError("");
      try {
        const snap = await getDocs(
          query(collection(db, kolekce.plan), orderBy("termin", "asc"), limit(PLAN_TABLE_LIMIT))
        );
        if (cancelled) return;
        const loaded: PlanTerminRow[] = [];
        snap.docs.forEach((d) => {
          const data = d.data();
          const cislo_zarizeni = typeof data.cislo_zarizeni === "string" ? data.cislo_zarizeni : "";
          // Řádky bez termínu (stav "chybi_termin") appka do měsíčního přehledu
          // nezahrnuje – nedají se zařadit do žádného konkrétního měsíce.
          if (!cislo_zarizeni || !(data.termin instanceof Timestamp)) return;
          loaded.push({
            cislo_zarizeni,
            popis: typeof data.popis === "string" ? data.popis : "",
            termin: data.termin.toDate(),
          });
        });
        setRows(loaded);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Nepodařilo se načíst termíny revizí. Zkus to prosím znovu.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();
    return () => {
      cancelled = true;
    };
  }, [kolekce]);

  return { rows, loading, error };
}

type MesicniRadek = {
  mesicKlic: string; // "2026-03" – řadí se podle tohohle
  mesicDatum: Date; // 1. den měsíce (UTC) – jen pro zobrazení názvu
  pocetZarizeni: number;
  pocetBezCeny: number;
  celkovaCena: number;
};

function mesicKlic(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Spočítá měsíční náklady na revize – za každé zařízení s termínem
 * ("Revize platná do") vezme jeho cenu z ceníku (podle čísla zařízení) a
 * sečte ji do měsíce, do kterého termín spadá. Zařízení, které v ceníku
 * cenu nemá, se do součtu nezapočítá (appka o něm ale ví a v tabulce ho
 * u daného měsíce vypíše zvlášť, ať celková cena nevypadá jako kompletní,
 * i když ve skutečnosti chybí podklad pro část zařízení).
 */
function spocitatMesicniNaklady(planRows: PlanTerminRow[], cenyPodleZarizeni: Map<string, number>): MesicniRadek[] {
  const podleMesice = new Map<string, MesicniRadek>();

  for (const row of planRows) {
    const klic = mesicKlic(row.termin);
    let radek = podleMesice.get(klic);
    if (!radek) {
      radek = {
        mesicKlic: klic,
        mesicDatum: new Date(Date.UTC(row.termin.getUTCFullYear(), row.termin.getUTCMonth(), 1)),
        pocetZarizeni: 0,
        pocetBezCeny: 0,
        celkovaCena: 0,
      };
      podleMesice.set(klic, radek);
    }
    radek.pocetZarizeni += 1;
    const cena = cenyPodleZarizeni.get(row.cislo_zarizeni);
    if (cena === undefined) {
      radek.pocetBezCeny += 1;
    } else {
      radek.celkovaCena += cena;
    }
  }

  return Array.from(podleMesice.values()).sort((a, b) => a.mesicKlic.localeCompare(b.mesicKlic));
}

type SkupinaCeny = {
  cena: number | null; // null = zařízení bez ceny v ceníku
  pocet: number;
  soucet: number;
};

type PolozkaMesice = {
  cislo_zarizeni: string;
  popis: string;
  cena: number | null;
  termin: Date;
};

/**
 * Rozpad nákladů jednoho měsíce: zařízení seskupená podle ceny za kus (cena
 * z ceníku bývá stejná pro celé skupiny – např. prodlužovačky) a plný seznam
 * zařízení. Popis bere z plánu, případně z ceníku, když v plánu chybí.
 */
function rozpadMesice(
  planRows: PlanTerminRow[],
  cenyPodleZarizeni: Map<string, number>,
  popisyPodleZarizeni: Map<string, string>,
  klic: string
): { skupiny: SkupinaCeny[]; polozky: PolozkaMesice[] } {
  const polozky: PolozkaMesice[] = planRows
    .filter((r) => mesicKlic(r.termin) === klic)
    .map((r) => ({
      cislo_zarizeni: r.cislo_zarizeni,
      popis: r.popis || popisyPodleZarizeni.get(r.cislo_zarizeni) || "",
      cena: cenyPodleZarizeni.get(r.cislo_zarizeni) ?? null,
      termin: r.termin,
    }))
    .sort((a, b) => a.cislo_zarizeni.localeCompare(b.cislo_zarizeni, "cs", { numeric: true }));

  const podleCeny = new Map<number | null, SkupinaCeny>();
  for (const p of polozky) {
    const skupina = podleCeny.get(p.cena) ?? { cena: p.cena, pocet: 0, soucet: 0 };
    skupina.pocet += 1;
    skupina.soucet += p.cena ?? 0;
    podleCeny.set(p.cena, skupina);
  }
  // Nejdražší skupiny nahoře, zařízení bez ceny úplně dole.
  const skupiny = Array.from(podleCeny.values()).sort((a, b) => (b.cena ?? -1) - (a.cena ?? -1));
  return { skupiny, polozky };
}

/** Excel s rozpadem nákladů jednoho měsíce: list "Souhrn" (po cenách) + list "Zařízení". */
function exportujMesicDoExcelu(
  mesicDatum: Date,
  klic: string,
  rozpad: { skupiny: SkupinaCeny[]; polozky: PolozkaMesice[] }
) {
  const celkem = rozpad.skupiny.reduce((sum, s) => sum + s.soucet, 0);
  const pocet = rozpad.polozky.length;

  const souhrn: (string | number)[][] = [
    [`Náklady na revize – ${formatMesic(mesicDatum)}`],
    [],
    ["Cena za kus (Kč)", "Počet zařízení", "Cena celkem (Kč)"],
    ...rozpad.skupiny.map((s) => [s.cena === null ? "bez ceny v ceníku" : s.cena, s.pocet, s.cena === null ? "" : s.soucet]),
    [],
    ["Celkem", pocet, celkem],
  ];
  const listSouhrn = XLSX.utils.aoa_to_sheet(souhrn);
  listSouhrn["!cols"] = [{ wch: 22 }, { wch: 16 }, { wch: 18 }];

  const listZarizeni = XLSX.utils.json_to_sheet(
    rozpad.polozky.map((p) => ({
      "Číslo zařízení": p.cislo_zarizeni,
      Popis: p.popis,
      "Cena (Kč)": p.cena ?? "",
      "Revize platná do": p.termin.toLocaleDateString("cs-CZ", { timeZone: "UTC" }),
    }))
  );
  listZarizeni["!cols"] = [{ wch: 16 }, { wch: 55 }, { wch: 12 }, { wch: 18 }];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, listSouhrn, "Souhrn");
  XLSX.utils.book_append_sheet(workbook, listZarizeni, "Zařízení");
  XLSX.writeFile(workbook, `naklady-revize-${klic}-${new Date().toISOString().slice(0, 10)}.xlsx`);
}

function formatMesic(d: Date): string {
  const text = d.toLocaleDateString("cs-CZ", { month: "long", year: "numeric", timeZone: "UTC" });
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Měsíční náklady na revize – spojuje "Revize platná do" (termín z hlavního
 * přehledu, kolekce "planovane_revize") s cenou zařízení z ceníku výš. Ceny
 * appka dostává hotové jako prop (viz CenikPage), ať appka nečte kolekci
 * "cenik" z Firestore dvakrát.
 */
function MesicniNaklady({ cenikRows, cenikLoading }: { cenikRows: CenikRow[] | null; cenikLoading: boolean }) {
  const { rows: planRows, loading: planLoading, error: planError } = usePlanTerminy();

  const cenyPodleZarizeni = new Map<string, number>();
  (cenikRows ?? []).forEach((r) => cenyPodleZarizeni.set(r.cislo_zarizeni, r.cena));

  const popisyPodleZarizeni = new Map<string, string>();
  (cenikRows ?? []).forEach((r) => popisyPodleZarizeni.set(r.cislo_zarizeni, r.popis));
  const [vybranyMesic, setVybranyMesic] = useState<string | null>(null);

  const loading = planLoading || cenikLoading;
  const mesice = planRows ? spocitatMesicniNaklady(planRows, cenyPodleZarizeni) : [];
  const dnesniMesic = mesicKlic(new Date());
  const celkemBezCeny = mesice.reduce((sum, m) => sum + m.pocetBezCeny, 0);

  return (
    <div className="overflow-hidden rounded-lg bg-white shadow-sm">
      <div className="bg-navy px-[18px] py-2.5 text-[13px] font-bold text-white">
        Měsíční náklady na revize (podle „Revize platná do“)
      </div>
      <div className="flex flex-col gap-3 px-[18px] py-5">
        <p className="text-[12.5px] text-gray-500">
          Kliknutím na měsíc se zobrazí rozpad nákladů a jde exportovat do Excelu. Za každý měsíc appka sečte cenu (z ceníku výš) u zařízení, jejichž „Revize platná do“ do
          daného měsíce spadá. Zařízení bez ceny v ceníku appka nezapočítá do součtu – jen jich u
          měsíce vypíše počet, ať je vidět, že cena za daný měsíc nemusí být úplná.
        </p>

        {planError && (
          <p className="rounded-md bg-red-50 px-3 py-2 text-[12.5px] text-red-600">{planError}</p>
        )}

        {loading && (
          <div className="py-6 text-center text-[13px] text-gray-400">Načítám…</div>
        )}

        {!loading && mesice.length === 0 && (
          <div className="py-6 text-center text-[13px] text-gray-400">
            Zatím žádná zařízení s termínem revize.
          </div>
        )}

        {!loading && mesice.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-gray-200 text-gray-500">
                  <th className="py-1.5 pr-4 font-semibold">Měsíc</th>
                  <th className="py-1.5 pr-4 font-semibold">Počet zařízení</th>
                  <th className="py-1.5 pr-4 font-semibold">Bez ceny v ceníku</th>
                  <th className="py-1.5 pr-4 font-semibold">Celková cena</th>
                </tr>
              </thead>
              <tbody>
                {mesice.map((m) => {
                  const otevreny = vybranyMesic === m.mesicKlic;
                  const rozpad =
                    otevreny && planRows
                      ? rozpadMesice(planRows, cenyPodleZarizeni, popisyPodleZarizeni, m.mesicKlic)
                      : null;
                  return (
                  <Fragment key={m.mesicKlic}>
                  <tr
                    onClick={() => setVybranyMesic(otevreny ? null : m.mesicKlic)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setVybranyMesic(otevreny ? null : m.mesicKlic);
                      }
                    }}
                    tabIndex={0}
                    aria-expanded={otevreny}
                    className={`cursor-pointer border-b border-gray-100 hover:bg-gray-50 ${m.mesicKlic === dnesniMesic ? "bg-blue-50" : ""}`}
                  >
                    <td className="py-1.5 pr-4 font-semibold">
                      {formatMesic(m.mesicDatum)}
                      {m.mesicKlic < dnesniMesic && <span className="ml-2 text-[10.5px] font-normal text-gray-400">(uplynulo)</span>}
                      {m.mesicKlic === dnesniMesic && <span className="ml-2 text-[10.5px] font-normal text-accent">(aktuální)</span>}
                    </td>
                    <td className="py-1.5 pr-4">{m.pocetZarizeni}</td>
                    <td className="py-1.5 pr-4">
                      {m.pocetBezCeny > 0 ? (
                        <span className="text-status-warn">{m.pocetBezCeny}</span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="py-1.5 pr-4 font-semibold">{formatCena(m.celkovaCena)}</td>
                  </tr>
                  {rozpad && (
                    <tr className="border-b border-gray-100 bg-gray-50">
                      <td colSpan={4} className="px-3 py-3">
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[12.5px] font-bold">Rozpad nákladů – {formatMesic(m.mesicDatum)}</span>
                          <button
                            type="button"
                            onClick={() => exportujMesicDoExcelu(m.mesicDatum, m.mesicKlic, rozpad)}
                            className="rounded-md bg-navy px-3 py-1.5 text-[12px] font-semibold text-white transition-colors hover:bg-navy-dark"
                          >
                            Export do Excelu
                          </button>
                        </div>
                        <table className="mb-3 w-full max-w-xl text-left text-[12.5px]">
                          <thead>
                            <tr className="border-b border-gray-200 text-gray-500">
                              <th className="py-1 pr-4 font-semibold">Cena za kus</th>
                              <th className="py-1 pr-4 font-semibold">Počet zařízení</th>
                              <th className="py-1 font-semibold">Cena celkem</th>
                            </tr>
                          </thead>
                          <tbody>
                            {rozpad.skupiny.map((sk) => (
                              <tr key={sk.cena ?? "bez-ceny"} className="border-b border-gray-100">
                                <td className="py-1 pr-4">
                                  {sk.cena === null ? (
                                    <span className="text-status-warn">bez ceny v ceníku</span>
                                  ) : (
                                    formatCena(sk.cena)
                                  )}
                                </td>
                                <td className="py-1 pr-4">{sk.pocet}</td>
                                <td className="py-1">{sk.cena === null ? "—" : formatCena(sk.soucet)}</td>
                              </tr>
                            ))}
                            <tr className="font-bold">
                              <td className="py-1 pr-4">Celkem</td>
                              <td className="py-1 pr-4">{rozpad.polozky.length}</td>
                              <td className="py-1">{formatCena(rozpad.skupiny.reduce((sum, sk) => sum + sk.soucet, 0))}</td>
                            </tr>
                          </tbody>
                        </table>
                        <details>
                          <summary className="cursor-pointer text-[12px] text-accent">
                            Zobrazit seznam zařízení ({rozpad.polozky.length})
                          </summary>
                          <div className="mt-2 max-h-80 overflow-y-auto">
                            <table className="w-full text-left text-[12px]">
                              <tbody>
                                {rozpad.polozky.map((p) => (
                                  <tr key={p.cislo_zarizeni} className="border-b border-gray-100">
                                    <td className="py-1 pr-4 font-semibold">{p.cislo_zarizeni}</td>
                                    <td className="py-1 pr-4">{p.popis || "—"}</td>
                                    <td className="py-1">{p.cena === null ? "—" : formatCena(p.cena)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </details>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                  );
                })}
              </tbody>
            </table>
            {celkemBezCeny > 0 && (
              <p className="mt-2 text-[11px] text-gray-400">
                Celkem {celkemBezCeny} {celkemBezCeny === 1 ? "zařízení" : "případů zařízení"} napříč měsíci nemá
                cenu v ceníku – jejich náklad není v součtech zahrnutý.
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default function CenikPage() {
  const { typ } = useTypRevize();
  // key = druh revizí – při přepnutí se celá stránka přemountuje, ať se
  // nepřenese rozpracovaný výběr souborů/náhled z ceníku jiného druhu.
  return <CenikStranka key={typ} />;
}

function CenikStranka() {
  const [reloadKey, setReloadKey] = useState(0);
  const { rows: cenikRows, loading: cenikLoading, error: cenikError } = useCenik(reloadKey);
  const { user } = useAuth();
  const { role } = useUserRole(user);

  return (
    <AuthGate>
      {(user) => (
        <div className="flex min-h-full flex-1 flex-col bg-[#eef1f5]">
          <AppHeader user={user} role={role} />
          <AppNav role={role} />

          <div className="flex flex-col gap-4 px-7 py-6">
            <CenikUpload onUlozeno={() => setReloadKey((k) => k + 1)} />
            <CenikPrehled rows={cenikRows} loading={cenikLoading} error={cenikError} />
            <MesicniNaklady cenikRows={cenikRows} cenikLoading={cenikLoading} />
          </div>
        </div>
      )}
    </AuthGate>
  );
}
