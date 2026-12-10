import Link from "next/link";
import { Mechanism } from "@/components/Mechanism";
import { LatencyLens } from "@/components/Lens";

/**
 * ONE FLAT PAGE. NO ACCORDION, NO STATE, NO CLIENT BOUNDARY.
 *
 * Every one of those is a deliberate refusal, and each has a reason that is not taste.
 *
 * An accordion is a click tax on a page whose only job is reading. Worse, a collapsed
 * `<details>` body is invisible to find-in-page in Safari and Firefox, so the one reader
 * who knows exactly which word they are looking for is the reader it fails. And worst:
 * every instrument panel on this site deep-links in here -- `/faq#check`, `/faq#house`,
 * `/faq#blocks` -- and an answer that is CLOSED when the link lands has not answered
 * anything. The anchor has to arrive on an open paragraph.
 *
 * No `"use client"`, which is what makes the above true of the SERVED HTML rather than of
 * the hydrated page. Both figures render at build time into `web/out/faq/index.html`, which
 * is what a crawler sees, what a screenshot sees, and what `scripts/lint-provenance.mjs`
 * scans -- `faq/index.html` is in its `APP_PAGES`.
 *
 * THE PROSE IS LIFTED, NOT WRITTEN. Almost every answer below is sentences moved verbatim
 * or near-verbatim out of the components and the README that already made the claim, and
 * the source is named in a comment above each one. That is not laziness: a claim rewritten
 * fresh is a claim nobody has checked, and this page is the one place a reader goes
 * expecting plain statements of fact. Where a sentence had to change to stand alone it was
 * trimmed rather than reworded.
 *
 * WHY THE TWO FIGURES ARE HERE AND NOT ON /evidence. `<Mechanism>` is a drawing of the
 * contract's rule and `<LatencyLens>` is a drawing of a unit test. Neither is a record of a
 * chain event, so neither is evidence -- they are the ARGUMENT, and the argument belongs on
 * the page that answers "why is it built this way". Both keep their own `<figure data-src>`
 * wrapper and their own "What produced this" caption, which travel with the component.
 *
 * WHY `.prose-measure` IS ON EVERY PARAGRAPH AND NOT ON THE ANSWER. It sets a 44rem max
 * width, which is right for a sentence and wrong for a figure: the mechanism SVG has a
 * 52rem min-width, so putting the measure on a wrapper would have forced the one diagram
 * that explains the whole product to live permanently inside a horizontal scrollbar. Text
 * is measured; figures get the page.
 */

const BOOK = "0xc4ea91Fe700918220423ac307C6B1c59650FFbfe";
const ROUTER = "0x5c3baE054e8b4915a13726B397b1AeA864247DBf";
const REPO = "https://github.com/IIITManjeet/Glasshouse";

/** The index, the page order and every heading, from one list. Two hand-maintained copies
 *  of a set of anchors is how a link to `#seald` ships. */
const GROUPS = [
  {
    id: "what-this-is",
    title: "What this is",
    questions: [
      ["what", "What is Glasshouse?"],
      ["bidding-for", "What am I actually bidding for?"],
      ["round", "How does a round work?"],
      ["second-price", "Why does the winner pay the runner-up’s price, not their own?"],
      ["sealed", "Why are bids sealed?"],
    ],
  },
  {
    id: "taking-part",
    title: "Taking part",
    questions: [
      ["need", "What do I need to bid?"],
      ["reveal", "What happens if I seal a bid and never reveal it?"],
      ["secret", "What is the bid secret and where is it kept?"],
      ["house", "Who is the “house” bidder, and why is it in every round?"],
      ["keeper", "Why is there sometimes no round open?"],
      ["blocks", "Why are windows counted in blocks, not seconds?"],
      ["real", "Is this a real market?"],
      ["rehearsal", "What is “Rehearsal”?"],
    ],
  },
  {
    id: "checking-it",
    title: "Checking it",
    questions: [
      ["check", "How do I check a round myself, without trusting this site?"],
      ["replay", "What does “matches an independent replay” mean?"],
      ["subgraph", "What is the subgraph for, and what does it refuse to compute?"],
    ],
  },
  {
    id: "v2",
    title: "v2: rooms, the timelock, the maker bond",
    questions: [
      ["v2-status", "Is v2 live?"],
      ["tlock", "What does it mean that a bid is sealed to a timelock?"],
      ["tlock-trust", "Who could read a sealed bid early, and what happens if drand stalls?"],
      ["tlock-onchain", "Why does the contract not check the drand signature itself?"],
      ["maker-bond", "What is the maker bond, and when does the maker lose it?"],
      ["offer-check", "Who checks the offer, and why only in the winner’s window?"],
      ["offer-check-limit", "What can the offer check not catch?"],
      ["rooms", "What is a room?"],
      ["rooms-invite", "How do invite-only rooms work, and what is not on chain?"],
    ],
  },
  {
    id: "why-built-this-way",
    title: "Why it is built this way",
    questions: [
      ["why-not-clock", "Why not a whitelist or a Dutch auction?"],
      ["why-not-avs", "Why not an AVS or restaking?"],
      ["contracts", "Where are the contracts, and who can change them?"],
      ["more", "Where is the long version?"],
    ],
  },
] as const;

const TITLES = new Map<string, string>(
  GROUPS.flatMap((g) => g.questions.map(([id, q]) => [id, q] as [string, string])),
);

const linkClass = "text-glass underline underline-offset-2";

/**
 * A question, with its heading text taken from the index rather than retyped.
 *
 * `scroll-mt-8` is the whole reason this is a component rather than a bare `<h3>`: an
 * anchor that lands with its own heading tucked against the top of the viewport reads as
 * having landed on the previous answer, which is the failure mode a deep link exists to
 * avoid.
 */
function Q({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    // 32px between questions, 24px for the first question under a group heading. A group
    // heading was the SAME distance from its first question as the questions were from each
    // other, so the headings floated between two blocks instead of owning the one below
    // them. (`[h2+&]` is the adjacent-sibling selector: this div directly after the h2.)
    //
    // 24 rather than the 20 the review suggested: globals.css's vertical scale is
    // 2/3/4/6/8/12/16 with one meaning each, and 6 IS "heading to its content". A 5 here
    // would have reintroduced the off-scale step this pass exists to delete.
    <div id={id} className="mt-8 scroll-mt-8 [h2+&]:mt-6">
      <h3 className="text-[1.0625rem] font-semibold text-ink">{TITLES.get(id)}</h3>
      <div className="mt-2 text-ink-soft">{children}</div>
    </div>
  );
}

/** A measured paragraph. Everything a person reads goes through this; nothing a machine
 *  drew does. */
function P({ children }: { children: React.ReactNode }) {
  return <p className="prose-measure mt-3 first:mt-0">{children}</p>;
}

export default function FaqPage() {
  return (
    <main>
      <h1 className="font-display text-3xl font-semibold text-ink">
        Questions, answered in full
      </h1>
      <p className="prose-measure mt-3 text-ink-soft">
        Every answer is open. Nothing here is behind a click, because the panels on the rest
        of the site link into this page and an answer you have to expand has not been given.
      </p>

      {/* The index is a list of anchors and nothing cleverer. It is also the only place the
          shape of the page is visible at a glance, which is exactly what a reader who
          arrived from a deep link needs in order to know what else is here. */}
      <nav
        aria-label="Questions on this page"
        className="mt-8 grid grid-cols-1 gap-x-8 gap-y-6 border-y border-rule py-4 sm:grid-cols-2"
      >
        {GROUPS.map((g) => (
          <div key={g.id}>
            <h2 className="text-[0.6875rem] font-medium uppercase tracking-[0.08em] text-ink-faint">
              {g.title}
            </h2>
            <ul className="mt-2 space-y-2">
              {g.questions.map(([anchor, question]) => (
                <li key={anchor}>
                  <a
                    href={`#${anchor}`}
                    className="text-[0.8125rem] text-ink-soft underline-offset-2 hover:text-glass hover:underline"
                  >
                    {question}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>

      {/* ============================================================== 1 =============== */}
      <section id="what-this-is" className="mt-12 scroll-mt-8">
        <h2 className="border-b border-rule pb-2 font-display text-xl font-semibold text-ink">
          What this is
        </h2>

        {/* Lifted: app/page.tsx headline and standfirst, plus README.md "What Glasshouse
            adds". The opcode and the slot it occupies are the README's own words. */}
        <Q id="what">
          <P>
            SwapVM ships two ways to allocate the right to fill an order. One asks who you
            are. The other asks what time it is. Glasshouse asks what you will pay — a
            sealed-bid, second-price auction, settled on chain.
          </P>
          <P>
            It is one custom instruction: <code className="font-mono">Opcode._2e</code>, the
            free slot immediately after{" "}
            <code className="font-mono">WhitelistSequential</code> in SwapVM&rsquo;s{" "}
            <em>Conditions &amp; access guards</em> bank, gating the fill on a sealed-bid,
            second-price auction with a committed close. The winning bid is a price
            improvement in basis points applied to{" "}
            <code className="font-mono">balanceIn</code>, so ordinary SwapVM settlement
            delivers the surplus to the maker. No transfer, no custody, no fee router.
          </P>
        </Q>

        {/* Lifted verbatim: components/HowToBid.tsx:34-38. */}
        <Q id="bidding-for">
          <P>
            Bidding is for the right to <em>fill</em> an order — to be the one who trades
            against it. You bid in basis points of improvement you are willing to give the
            maker, and the winner pays the runner-up&rsquo;s bid, not their own.
          </P>
        </Q>

        {/* The figure first, then the steps. `Mechanism` draws all three phases at once,
            which is the one thing no live board can do: a board shows whichever phase
            happens to be running when you arrive. */}
        <Q id="round">
          <P>
            Three phases, disjoint in block space: commit, reveal, settle. The picture is the
            whole round at once; the steps under it are the same round from the
            bidder&rsquo;s side.
          </P>
          <div className="mt-6">
            <Mechanism />
          </div>
          {/* Lifted verbatim: components/HowToBid.tsx:46-57, the four steps. */}
          <ol className="mt-6 space-y-4">
            {[
              [
                "Connect a wallet on Base",
                "A browser wallet — MetaMask, Rabby — on Base mainnet. You need a little ETH for gas. Reading the board needs no wallet at all; only bidding does.",
              ],
              [
                "Seal a bid while the commit window is open",
                "You send a hash of your number and a secret, never the number. Nobody — not other bidders, not the maker, not us — can read it. Your position in the queue is fixed the moment you commit, so bidding early cannot be punished and cannot be gamed.",
              ],
              [
                "Open it while the reveal window is open",
                "You send the number and the secret, and the contract checks they match the hash you committed. A bid that is never opened cannot win. This is the step people forget, and the one your record on this site remembers.",
              ],
              [
                "If you win, fill inside your exclusive window",
                "The highest revealed bid wins and pays the second-highest — or the reserve, if there was no second. For a short window only you may fill at that improved price. After it, anyone may fill at the base price instead.",
              ],
            ].map(([title, body], i) => (
              <li key={title} className="prose-measure flex gap-3">
                <span aria-hidden className="tnum mt-0.5 shrink-0 text-glass">
                  {i + 1}
                </span>
                <div>
                  <div className="font-medium text-ink">{title}</div>
                  <p className="mt-2">{body}</p>
                </div>
              </li>
            ))}
          </ol>
          <p className="prose-measure mt-4 text-ink-faint">
            The windows this Book is opened with are 30 blocks to commit, 30 to open and 15
            exclusive — about a minute each at Base&rsquo;s block time.
          </p>
        </Q>

        {/* Lifted: components/Settlement.tsx:372-383 caption, components/Receipt.tsx:237,
            components/Mechanism.tsx:192-193. All three already said it; none of them said it
            anywhere a reader could find on purpose. */}
        <Q id="second-price">
          <P>
            Because paying the runner-up rather than your own bid is what makes bidding your
            true value safe: what you bid decides <em>whether</em> you win, not what you pay
            for it. On the settlement chart the price line is drawn from the runner-up
            because that is where the number comes from — the winner&rsquo;s own bid decided
            only that they won.
          </P>
          <P>
            The price is <code className="font-mono">clearingBps</code> —{" "}
            <code className="font-mono">max(reserveBps, secondBps)</code> from
            GlasshouseBook.sol:229, not a figure computed by this site. The gap between what
            the winner bid and what the winner paid is printed on every receipt as{" "}
            <em>what the winner kept</em>, and it is the reason bidding true is safe.
          </P>
        </Q>

        {/* Lifted: README.md "Why sealed rather than open". */}
        <Q id="sealed">
          <P>
            Sealed rather than open, for{" "}
            <strong className="font-medium text-ink">shill resistance</strong>: an open
            second-price auction lets the maker insert a bid just under the top. A commitment
            is a hash of the bid, a salt and the order, so until the reveal window opens there
            is nothing for anyone — the maker included — to read and bid against.
          </P>
          <P>
            Sealing alone is not enough, though. Reveals are optional, so a maker can seal
            several shill bids and, once the honest bids are open, reveal only the one just
            under the top. On the deployed v1 Book that costs the maker nothing, because the
            bonds of the shills it never reveals are paid back to it. v2 burns those bonds, so
            each withheld shill costs the maker a bond.
          </P>
        </Q>
      </section>

      {/* ============================================================== 2 =============== */}
      <section id="taking-part" className="mt-12 scroll-mt-8">
        <h2 className="border-b border-rule pb-2 font-display text-xl font-semibold text-ink">
          Taking part
        </h2>

        {/* Lifted: components/HowToBid.tsx:43-44, plus the reading-needs-no-wallet rule
            that app/layout.tsx states in a comment and the site never stated to a reader. */}
        <Q id="need">
          <P>
            A browser wallet — MetaMask, Rabby — on Base mainnet, and a little ETH for gas.
            That is all.
          </P>
          <P>
            Reading this site needs no wallet at all; only bidding does. That is deliberate,
            and it is one of the better decisions in the product: a page arguing that you do
            not have to trust it should not ask you to sign something before it will show you
            why.
          </P>
        </Q>

        {/* Lifted: components/BidPanel.tsx:845-851 (the "missed" state) and :866-869 (the
            warning shown to anyone holding a sealed bid). */}
        <Q id="reveal">
          <P>
            The bid is void. Nothing is taken from your wallet beyond gas — the bid simply
            does not count, and the round clears without it, which is exactly the cost of
            silence the bond exists to price.
          </P>
          <P>
            This page cannot reveal for you. If nothing signs the reveal between the block
            after the commit window closes and the block the reveal window ends on, the bid is
            void. It is the step people forget, and the one your{" "}
            <Link href="/account" className={linkClass}>
              record on this site
            </Link>{" "}
            remembers: bids sealed against bids opened is a reliability record, and the
            contract cannot tell someone who left a bid sealed from someone who simply went
            away.
          </P>
        </Q>

        {/* Lifted: components/BidPanel.tsx:316-318 and :504-506. */}
        <Q id="secret">
          <P>
            Your bid is a hash of the number and a salt. The pair of them — the bps and the
            salt — is the bid secret, and it is stored in this browser only. Copy it if you
            might reveal from another one: a sealed bid can only be opened with its secret, by
            anyone, including us.
          </P>
          <P>
            If you lost the browser but kept the numbers, the bid panel takes them back by
            hand. Nothing is validated there — the contract checks the pair at reveal, and a
            wrong one is rejected without costing the bid.
          </P>
        </Q>

        {/* README.md:99-107, IN FULL and not trimmed. This is the single most important
            disclosure on the site: the maker bids in its own auctions. Shortening it would be
            the one edit on this page that changes a claim. */}
        <Q id="house">
          <P>
            <strong className="font-medium text-ink">
              The demo maker bids in its own auctions, and it is labelled on the board.
            </strong>{" "}
            The keeper that keeps a live round on the page also places one bid per round, from
            the maker&rsquo;s own address, so that a lone visitor sees a second price rather
            than the reserve — a second-price auction with one bidder clears at the reserve and
            demonstrates nothing.
          </P>
          <P>
            It commits at index 0, before any visitor can have acted; it cannot read a sealed
            rival; it never reveals early; and its bond is 0. So it behaves as a randomised
            hidden reserve drawn from 60&ndash;200 bps, well under{" "}
            <code className="font-mono">maxBps</code>, and any real bidder can outbid it. It is
            marked <span className="chip">house · the maker</span> on its own bid card rather
            than explained away. A production maker would set{" "}
            <code className="font-mono">reserveBps</code> and not bid at all.
          </P>
        </Q>

        {/* Lifted: components/BidPanel.tsx:920-922. The hedge in that sentence is itself a
            recorded correction -- the panel used to promise a round unconditionally. */}
        <Q id="keeper">
          <P>
            A keeper opens the rounds. While it is running a new one arrives every couple of
            minutes and takes bids for its whole commit window — but nothing here can tell you
            whether it is running now, so this is what usually happens rather than a promise.
          </P>
          <P>
            The keeper is a script, not a hosted service. When there is no round open the board
            says so, and{" "}
            <Link href="/rounds" className={linkClass}>
              the rounds table
            </Link>{" "}
            says which phase the most recent one reached.
          </P>
        </Q>

        {/* Lifted: components/Auction.tsx:59-63, the Countdown header comment. */}
        <Q id="blocks">
          <P>
            Because the contract has no clock. It compares{" "}
            <code className="font-mono">block.number</code> against boundaries written when the
            round opened, so blocks are the enforced number.
          </P>
          <P>
            Seconds are this page multiplying blocks by an assumed 2 s, and they are wrong
            whenever Base is not producing at exactly that rate. Printing the estimate in the
            same weight as the enforced number would be the page quietly promoting its own
            guess — so blocks lead and seconds follow, everywhere.
          </P>
        </Q>

        <Q id="real">
          <P>
            No. Live rounds run with bond 0 and dust-sized orders, and the maker bids in its
            own auctions so that a lone visitor sees a second price at all. This is a working
            mechanism, not a market.
          </P>
          <P>
            What is real is the code path: the contracts are on Base mainnet, the auctions are
            real transactions, the clearing price is computed on chain, and every figure on
            this site can be re-derived from the Book&rsquo;s own logs by someone who does not
            trust it. The figures on{" "}
            <Link href="/evidence" className={linkClass}>
              the evidence page
            </Link>{" "}
            are counts, never shares, for the same reason.
          </P>
        </Q>

        {/* Lifted: components/DemoMode.tsx:26-37. */}
        <Q id="rehearsal">
          <P>
            A replay, and every number in it is simulated. Nothing in rehearsal was read from
            Base or from any chain. A round on Base takes 75 blocks, about two and a half
            minutes, and the keeper only opens one while it is running — so the rehearsal
            replays the full lifecycle at <span className="tnum">1 block / 0.4 s</span> against
            the same components, using the contract&rsquo;s own arithmetic over assigned bids.
          </P>
          <P>
            It is produced by <code className="font-mono">web/lib/simulate.js</code>. The block
            numbers it shows count from a chosen origin and are not Base blocks, and bidding is
            disabled: a commitment signed against a synthetic order hash could never be
            revealed. Whenever it is on, a banner says so on every page.
          </P>
        </Q>
      </section>

      {/* ============================================================== 3 =============== */}
      <section id="checking-it" className="mt-12 scroll-mt-8">
        <h2 className="border-b border-rule pb-2 font-display text-xl font-semibold text-ink">
          Checking it
        </h2>

        {/* Lifted: components/Receipt.tsx:313-316, and the two commands castCommands()
            builds at :43-49. The block range is per-round there; the shape is the same. */}
        <Q id="check">
          <P>
            Every figure on a receipt comes out of two calls. They need{" "}
            <code className="font-mono">foundry</code> and nothing else — no key, no account,
            no permission from us. Take the round&rsquo;s maker and order hash off its row in{" "}
            <Link href="/rounds" className={linkClass}>
              the rounds table
            </Link>
            , and the block range off the round&rsquo;s own page.
          </P>
          <pre className="mt-4 overflow-x-auto rounded-control bg-sunk p-3 font-mono text-[0.72rem] leading-relaxed text-ink-soft">
            {`# the auction struct, exactly as the contract stores it
cast call ${BOOK} "auctions(address,bytes32)" <maker> <orderHash> --rpc-url https://mainnet.base.org

# every commit and reveal on this round, in the order they landed
cast logs --address ${BOOK} --from-block <opened> --to-block <exclusiveEnd> --rpc-url https://mainnet.base.org`}
          </pre>
          <P>
            Every receipt on this site carries a <em>Check this yourself</em> panel with those
            two commands already filled in for that round, and a button to copy them.
          </P>
        </Q>

        {/* Lifted: components/Verification.tsx:6-27 header comment, and README.md:288-292 on
            what the replay compares and what it refuses to report as a disagreement. */}
        <Q id="replay">
          <P>
            <code className="font-mono">scripts/verify-run.mjs</code> reads the Book&rsquo;s
            logs, re-derives every auction outcome from the raw reveals{" "}
            <em>without importing any of the three implementations of the clearing rule</em>,
            and reports whether they agree. The settlement replay re-derives the
            contract&rsquo;s own top-2 rule from the reveals and compares it against what{" "}
            <code className="font-mono">settle()</code> emitted — a check, never an echo.
          </P>
          <P>
            What the evidence page shows is a snapshot of a run, not a live check, and
            everything about how it is presented keeps saying so: it prints the block it was
            taken at, the RPC it asked, and when. The failures are shown first and in full,
            because the verifier&rsquo;s entire worth is that it reports what it could not
            confirm — a panel that showed only the passes would be advertising a tool while
            defeating it. The direct-chain reader cannot run the replay at all and reports{" "}
            <code className="font-mono">null</code> rather than{" "}
            <code className="font-mono">false</code>: <em>not checked</em> and{" "}
            <em>checked and disagreed</em> are very different claims.
          </P>
        </Q>

        {/* Lifted: components/Timeline.tsx:18-35 and components/Record.tsx:14-31 header
            comments, plus README.md:294-295. The README sentence there names a metric whose
            acronym the provenance lint forbids on an app page, so it is spelled out rather
            than quoted. */}
        <Q id="subgraph">
          <P>
            Two questions the chain reader cannot answer. One is order: everything else shows a
            round&rsquo;s <em>current</em> state, and the timeline shows the sequence that
            produced it — which reveal took the lead from whom, and what the clearing price was
            immediately after each one. That ordering is the argument, not decoration: you can
            watch the number move to each new runner-up as the reveals land, and watch it not
            move when the winner&rsquo;s own bid comes in. The other is history: whether an
            address has ever left a bid sealed needs every round the Book has ever had, not the
            recent window the board holds.
          </P>
          <P>
            It re-derives nothing. The reveal event stores{" "}
            <code className="font-mono">bestBpsAfter</code>,{" "}
            <code className="font-mono">secondBpsAfter</code> and{" "}
            <code className="font-mono">clearingBpsAfter</code> — the state after that reveal
            was applied — specifically so a reader can replay a round without re-implementing
            the clearing rule.
          </P>
          <P>
            What it refuses: not a win rate, not a share, not a rank, not a profit figure.
            Rounds won is a count and is shown as a count, and where a denominator exists it is
            printed beside the numerator rather than divided into it. Conformance to the
            generic indexing schema is not claimed either — it wants non-null dollar
            value-locked and revenue fields that an auction book does not have and that we
            would have to fabricate.
          </P>
        </Q>
      </section>

      {/* ============================================================== 3b =============== */}
      <section id="v2" className="mt-12 scroll-mt-8">
        <h2 className="border-b border-rule pb-2 font-display text-xl font-semibold text-ink">
          v2: rooms, the timelock, the maker bond
        </h2>

        {/* Lifted: DEPLOY.md v2 "The approval gate (D-v2-11)" and config/deployments.json. */}
        <Q id="v2-status">
          <P>
            Deployed, not yet run. v2 is a new Book and a factory that makes one Book per room; the
            v1 Book the live board runs on has no upgrade path, so v2 is a second deployment beside
            it, not a change to it. The factory and the public room went to Base on 10 December
            2026, after a rehearsal on a fork of Base was read and approved (DECISIONS.md D-v2-11).
            No round has run on them yet, so everything below describes what the v2 contracts do;
            what has run is on <a href="/rooms" className={linkClass}>/rooms</a>.
          </P>
        </Q>

        {/* Lifted: docs/design/v2.md §3.4 and §4.8. */}
        <Q id="tlock">
          <P>
            When you bid in a v2 round, your bid is encrypted to a future round of drand, a public
            randomness beacon run by the League of Entropy, chosen so the beacon arrives shortly
            after bidding closes. The ciphertext goes on chain with your commitment. Once that
            beacon is published, anyone can decrypt every bid and open it on the Book with{" "}
            <code className="font-mono">revealFor</code>; the contract checks the opened bid against
            your own commitment, so whoever opens it cannot change it.
          </P>
          <P>
            So you do not have to come back to reveal. And the order bids are opened in does not
            matter: the result is the same whoever is fastest. You can still open your own bid
            yourself; this browser keeps the secret either way. If a round opened so late that its
            beacon would be public before bidding closes, the page refuses to seal to it, puts
            random bytes on chain instead, and tells you that only you can reveal that bid.
          </P>
        </Q>

        {/* Lifted: docs/design/v2.md §4.2, and config/drand.json threshold.status. */}
        <Q id="tlock-trust">
          <P>
            The beacon is a threshold signature. drand&rsquo;s own figure at quicknet&rsquo;s launch
            was a threshold of 12 out of 22 nodes; that is documented, not live-verified, because
            no public endpoint serves the current group file. If that many operators colluded they
            could decrypt every sealed bid before bidding closed, which turns the round back into
            open bidding. Nobody&rsquo;s funds move because of it.
          </P>
          <P>
            If the network stalls or withholds, nobody can decrypt in the reveal window and every
            bidder has to reveal their own bid, as in v1. That is why the secret is still saved
            before the wallet opens and the reveal button stays: anyone can open your bid for you;
            only you can guarantee it.
          </P>
        </Q>

        {/* Lifted: docs/design/v2.md §4.6, D-v2-8. */}
        <Q id="tlock-onchain">
          <P>
            It could. The BLS12-381 precompiles are live on Base, and a proof would cost over
            100,000 gas: about 103,000 for the pairing check, plus hashing the round onto the
            curve. It would change nothing the contract decides. A wrong plaintext
            is already caught by the commitment check, so an off-chain decryptor cannot lie; and
            whether nobody revealed because drand withheld or because a ciphertext was garbage,
            bidders self-reveal or forfeit either way. So it is left out, on purpose (D-v2-8).
          </P>
        </Q>

        {/* Lifted: docs/design/v2.md §3.1, "Disposition at settle" and "Sizing". */}
        <Q id="maker-bond">
          <P>
            In v1 bidders escrow a bond and the maker escrows nothing, so a maker could sell an
            exclusive window on an order that was never there. In v2 a maker can put up a bond at
            open, in the same token as the bidders&rsquo; bonds, together with the offer it
            promises: which token, and how much of it. A bonded round can only open if the order is
            already shipped to Aqua with at least that depth.
          </P>
          <P>
            The bond goes to the winner only on positive evidence: the offer was checked during the
            winner&rsquo;s exclusive window and found missing. Then any unrevealed bidder bonds go
            to the winner too, because a maker must not profit from a round it broke. Otherwise the
            bond goes back to the maker. A round opened from this site has no shipped order behind
            it, so it carries no maker bond, and the receipt says &ldquo;unbonded maker&rdquo;
            rather than nothing. The house sizes its bond at about three rounds of a bidder&rsquo;s
            gas on Base, measured, not a rule the contract enforces.
          </P>
        </Q>

        {/* Lifted: docs/design/v2.md §3.1, "Why in the window and nowhere else" and "Why sticky". */}
        <Q id="offer-check">
          <P>
            Anyone, with one call, <code className="font-mono">checkOffer</code>. It reads four
            things from chain: the order is shipped to Aqua, its declared balance covers the
            promise, the maker&rsquo;s wallet holds it, and Aqua is approved to take it. Fail any
            one and the maker is flagged, for good.
          </P>
          <P>
            Only in the winner&rsquo;s window, because that is the one time the maker has no
            excuse. Before it, nobody can fill yet and the maker may still be arranging inventory.
            After it, the maker may legitimately take the order down. Inside it only the winner can
            fill, so an unfillable offer means exactly one thing: the maker sold exclusivity on
            something that was not there. Once flagged it stays flagged, so a maker who restores
            the offer after being caught cannot win the race back.
          </P>
        </Q>

        {/* Lifted: docs/design/v2.md §3.1, "What the check cannot catch". */}
        <Q id="offer-check-limit">
          <P>
            A maker who takes the order down in the last block of the window, after the last check
            in it. Base has no public mempool, so the winner cannot see it coming; the
            winner&rsquo;s own fill attempt is the natural last check. A smart-account winner can
            check and fill in one transaction; an ordinary wallet cannot. It is a residual, stated
            here rather than hidden.
          </P>
        </Q>

        {/* Lifted: docs/design/v2.md §5. */}
        <Q id="rooms">
          <P>
            A room is its own Book, made by the factory with one call: its own rounds, its own
            escrow, and optionally its own invite list. A bug or a dispute in one room cannot reach
            another&rsquo;s funds, because they are different contracts. The factory and every
            Book have no owner and no admin: nobody, including whoever created the room, can change
            its rules or move what it holds. The public room the house keeper runs is simply the
            first room, created at deploy.
          </P>
        </Q>

        {/* Lifted: docs/design/v2.md §3.3 and §7 /rooms/new. */}
        <Q id="rooms-invite">
          <P>
            The creator pastes a list of addresses; the page builds a Merkle tree from it, the way
            OpenZeppelin&rsquo;s tools do, and creates the room with only the root. Only members
            can open or queue a round and bid. Revealing, settling, every claim, and opening the
            next round a member has already queued stay open to anyone, so a room can never get
            stuck. Each member gets their own link carrying their proof, and the Book
            checks the proof against the address that sends the transaction, so a forwarded link is
            useless to anyone else.
          </P>
          <P>
            The list itself is not on chain. Whoever holds it can make invites; whoever loses it
            cannot add a proof for anyone. The create page keeps a copy in that browser and offers
            it as a file. The root is immutable: a different list is a new room.
          </P>
        </Q>
      </section>

      {/* ============================================================== 4 =============== */}
      <section id="why-built-this-way" className="mt-12 scroll-mt-8">
        <h2 className="border-b border-rule pb-2 font-display text-xl font-semibold text-ink">
          Why it is built this way
        </h2>

        <Q id="why-not-clock">
          <P>
            Because neither of them allocates by what the fill is actually worth. The figure
            below is the same three bidders under both rules — only the rule for choosing among
            them differs, and the axis each rule ignores is drawn rather than deleted.
          </P>
          <div className="mt-6">
            <LatencyLens />
          </div>
          {/* Lifted: README.md "The problem", the two paragraphs -- identity and clock. */}
          <div className="mt-6">
            <P>
              <strong className="font-medium text-ink">
                By identity — <code className="font-mono">WhitelistSequential</code> (
                <code className="font-mono">0x2d</code>).
              </strong>{" "}
              A hardcoded ladder of privileged takers, each with an exclusive window. An
              unlisted taker does not merely lose priority: it reverts until the entire
              cumulative ladder has elapsed. It is a cartel ladder written into the order.
            </P>
            <P>
              <strong className="font-medium text-ink">
                By clock — <code className="font-mono">DutchAuctionBalanceIn</code> /{" "}
                <code className="font-mono">Out</code> (<code className="font-mono">0x94</code>{" "}
                / <code className="font-mono">0x95</code>).
              </strong>{" "}
              The price is a pure function of{" "}
              <code className="font-mono">block.timestamp</code>. Every transaction in a block
              shares one timestamp, so every bidder in that block faces an identical price and
              valuation cannot break the tie. Allocation is decided by intra-block ordering —
              by priority fee and builder placement — and the surplus above the posted price is
              competed away into priority fees paid to the builder, not returned to the maker.
              The descending clock does not price the order; it runs a latency auction whose
              proceeds leak out of the protocol.
            </P>
            <P>
              A maker who does not want an auction leaves{" "}
              <code className="font-mono">0x2e</code> out of the program, and nothing here
              applies to them — that is the point of it being an opcode rather than a protocol
              rule.{" "}
              <Link href="/evidence" className={linkClass}>
                The evidence page
              </Link>{" "}
              carries the measured difference: the same order, the same three participants,
              under all three gates, from one Foundry test.
            </P>
          </div>
        </Q>

        {/* Lifted: README.md:303-317. */}
        <Q id="why-not-avs">
          <P>
            Because there is nothing here to secure. An off-chain auction committed by a signed
            operator quorum is an <em>unverifiable assertion</em>, and assertions need economic
            backing plus a challenge window — that design is correct for problems forced by
            latency. Loss-versus-rebalancing is per-block, and a commit-reveal auction cannot
            resolve inside one block, so those auctions <em>must</em> run off chain.
          </P>
          <P>
            Taker priority on a resting order is not per-block. Glasshouse can afford 150
            seconds, and for that price the winner is computed{" "}
            <strong className="font-medium text-ink">on chain</strong> from revealed bids:{" "}
            <code className="font-mono">outcome()</code> is a view function over state written
            permissionlessly by <code className="font-mono">commit</code> and{" "}
            <code className="font-mono">reveal</code>, with no owner, no admin and no upgrade
            path. Nobody makes a claim, so there is no claim to challenge. Adding an AVS would
            mean introducing a trusted party in order to then buy machinery to constrain it.
          </P>
          <P>
            The general rule: verify on chain when you can afford the latency; secure
            economically off chain when you cannot. Where defection <em>is</em> possible we
            already use capital at risk — <code className="font-mono">claimForfeit</code>,{" "}
            <code className="font-mono">claimUnrevealed</code>,{" "}
            <code className="font-mono">claimBond</code>.
          </P>
        </Q>

        {/* Lifted: README.md:137-143, plus the maker-side-bond asymmetry at :296-302, which
            is the unflattering half and is the reason this answer is not just two addresses. */}
        <Q id="contracts">
          <P>
            <code className="font-mono">GlasshouseBook</code> at{" "}
            <a
              href={`https://basescan.org/address/${BOOK}`}
              title={BOOK}
              target="_blank"
              rel="noopener"
              className={`${linkClass} tnum`}
            >
              0xc4ea…Fbfe
            </a>{" "}
            and <code className="font-mono">GlasshouseRouter</code> at{" "}
            <a
              href={`https://basescan.org/address/${ROUTER}`}
              title={ROUTER}
              target="_blank"
              rel="noopener"
              className={`${linkClass} tnum`}
            >
              0x5c3b…7DBf
            </a>
            , both on Base mainnet (8453). The footer carries them on every page, with the
            1inch Aqua the router points at.
          </P>
          <P>
            <code className="font-mono">GlasshouseBook</code> has{" "}
            <strong className="font-medium text-ink">
              no owner, no upgrade path, no admin
            </strong>
            . Auction parameters are immutable after{" "}
            <code className="font-mono">open()</code>. The answer to{" "}
            <em>
              who can change what <code className="font-mono">outcome()</code> returns?
            </em>{" "}
            is <em>nobody</em>, which is what makes the quote/swap consistency argument
            airtight.
          </P>
          <P>
            They are unaudited, and the known asymmetry is ours: bidders post bonds and the
            maker posts nothing, so a maker can open an auction against an order they never
            ship. The contract already refuses to mark a winner forfeited without positive
            evidence that someone else filled, precisely because it cannot distinguish a
            no-show from a misconfigured hook. A maker-side bond is the fix, and it means a new
            deployment — because the Book has no upgrade path by design.
          </P>
        </Q>

        <Q id="more">
          <P>
            The written argument is at{" "}
            <a href="/argument.html" className={linkClass}>
              /argument.html
            </a>{" "}
            — the same case at essay length, with the source paths inline. Every decision and
            the reason for it is in{" "}
            <a
              href={`${REPO}/blob/main/DECISIONS.md`}
              target="_blank"
              rel="noopener"
              className={linkClass}
            >
              DECISIONS.md<span aria-hidden> ↗</span>
            </a>
            , the design in{" "}
            <a
              href={`${REPO}/blob/main/docs/design/HLD.md`}
              target="_blank"
              rel="noopener"
              className={linkClass}
            >
              docs/design/HLD.md<span aria-hidden> ↗</span>
            </a>
            , and everything else in{" "}
            <a href={REPO} target="_blank" rel="noopener" className={linkClass}>
              the repository<span aria-hidden> ↗</span>
            </a>
            .
          </P>
        </Q>
      </section>
    </main>
  );
}
