import { useState } from 'react';
import { Download, ExternalLink, Info } from 'lucide-react';

/**
 * Business Intelligence page.
 *
 * Shows PDF exports of the Amazon QuickSight dashboard ("Smart Log Parser Dashboard").
 * These are STATIC SNAPSHOTS taken from QuickSight on 29 Nov 2026 from the data then in the
 * database (2 runs, 433 events). They do not update when new logs are uploaded: to refresh
 * them, re-export the CSV, refresh the QuickSight dataset, and export the dashboard to PDF again.
 * A live embedded dashboard is not wired up yet.
 */
const SHEETS = [
  {
    id: 'executive',
    label: 'Executive Overview',
    file: `${import.meta.env.BASE_URL}bi/executive-overview.pdf`,
    taken: '29 Nov 2026, 10:37 GMT',
    height: 'h-[1300px]',
  },
  {
    id: 'parameters',
    label: 'Parameters',
    file: `${import.meta.env.BASE_URL}bi/parameters.pdf`,
    taken: '29 Nov 2026, 15:15 GMT',
    height: 'h-[720px]',
  },
] as const;

const BIDashboard = () => {
  const [active, setActive] = useState<(typeof SHEETS)[number]['id']>('executive');
  const sheet = SHEETS.find(s => s.id === active)!;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-foreground">Business Intelligence</h2>
        <p className="text-xs text-muted-foreground">
          Amazon QuickSight dashboard for fab process and equipment engineers: alarm rates, top alarm codes,
          run health and parameter spread.
        </p>
      </div>

      <div className="flex items-start gap-2 rounded-lg border border-border bg-card/60 p-3 text-xs text-muted-foreground">
        <Info className="w-4 h-4 mt-0.5 flex-shrink-0 text-primary" />
        <p>
          <span className="font-medium text-foreground">Static snapshot, not live.</span> These are PDF exports taken on{' '}
          {sheet.taken} from 2 uploaded runs (433 events). They do not change when you upload new logs.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {SHEETS.map(s => (
          <button
            key={s.id}
            onClick={() => setActive(s.id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
              active === s.id
                ? 'bg-primary/15 text-primary border-primary/40'
                : 'text-muted-foreground border-border hover:text-foreground hover:bg-secondary/50'
            }`}
          >
            {s.label}
          </button>
        ))}
        <div className="ml-auto flex items-center gap-2">
          <a
            href={sheet.file}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-border text-muted-foreground hover:text-foreground hover:bg-secondary/50"
          >
            <ExternalLink className="w-3.5 h-3.5" /> Open full size
          </a>
          <a
            href={sheet.file}
            download
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-border text-muted-foreground hover:text-foreground hover:bg-secondary/50"
          >
            <Download className="w-3.5 h-3.5" /> Download PDF
          </a>
        </div>
      </div>

      <div className={`w-full ${sheet.height} rounded-xl border border-border overflow-hidden bg-white`}>
        <object
          key={sheet.id}
          data={`${sheet.file}#toolbar=0&navpanes=0&view=FitH`}
          type="application/pdf"
          className="w-full h-full"
          aria-label={`${sheet.label} dashboard snapshot`}
        >
          <div className="p-6 text-sm text-muted-foreground">
            Your browser cannot show PDFs inline.{' '}
            <a href={sheet.file} className="text-primary underline" target="_blank" rel="noopener noreferrer">
              Open the PDF
            </a>
            .
          </div>
        </object>
      </div>
    </div>
  );
};

export default BIDashboard;
