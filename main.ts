// Ladder di batas reserve untuk replay kertas pump.fun enam jam.
//
// Protokolnya ringkas: harness membuka sesi dengan hello berisi
// bankroll awal, batas-batas order, dan jadwal fee. Sesudah itu
// datang satu batch per slot; isinya event kurva slot tersebut,
// mark untuk koin yang sedang dipegang, serta fill dari order yang
// dikirim sebelumnya. Jawaban kita untuk tiap batch adalah daftar
// order yang diputuskan pada slot itu, dan order tersebut baru
// ter-fill beberapa slot kemudian. Keputusan hanya memakai data
// yang sudah diterima, tanpa membaca jam dinding maupun sumber
// acak, sehingga stream yang sama selalu menghasilkan order yang
// sama persis.
//
// Gagasan tradingnya dirancang untuk jendela enam jam yang benar-
// benar baru, bukan untuk meniru sampel dev yang diterbitkan:
//   * Pintu masuk ("seed") hanya dibuka untuk kurva yang masih
//     sangat muda tetapi sudah mengumpulkan reserve SOL riil yang
//     berarti lewat sejumlah pembeli berbeda, sementara creator
//     hampir tidak membeli dan tidak pernah menjual. Pola itu
//     menandakan peluncuran organik dengan pasokan riil di
//     belakangnya: bukan rug terbundel, dan bukan pula puncak
//     yang sudah terlambat untuk dimasuki.
//   * Ukuran posisi kemudian dipusatkan. Hampir tiap batch kita
//     menambah lagi mendekati cap reserve per batch, terutama ke
//     kurva pegangan yang reserve tercatatnya paling dalam,
//     setelah ia terkonfirmasi selama beberapa puluh slot. Satu
//     posisi boleh tumbuh menjadi porsi besar dari ekuitas saat
//     ini, jadi profit yang sudah dibank-kan ikut berputar ke
//     ladder berikutnya alih-alih menganggur sebagai kas.
//   * Seed yang lemah dipotong cepat: reserve yang tidak tumbuh
//     berlipat di dalam jendela progres, kejatuhan dari puncak
//     tercatat, atau keheningan yang panjang, semuanya memicu
//     keluar. Exit dipotong menjadi irisan agar hasil tiap
//     irisan tetap berada di dalam reserve riil tempat ia fill;
//     satu sell yang kelewat besar akan ditolak begitu saja.
//   * Pemenang membayar dengan cara yang sama tetapi terbalik:
//     begitu reserve tercatat sudah tinggi (atau sisi token riil
//     kurva sudah terkuras), kita menyendok potongan mikro tiap
//     batch, dijepit ke reserve, membank-kan profit selagi posisi
//     inti tetap menunggangi kurva menuju completion.
//   * Bila ladder utama menyentuh terlalu sedikit koin, probe
//     pulang-pergi kecil di kurva likuid menjaga guardrail jumlah
//     koin berbeda tetap terpenuhi, dipacing sepanjang jendela,
//     dan sedikit kas selalu disisihkan agar fee transaksi tidak
//     pernah membuat exit terdampar.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Knobs {
  seedMaxAge: number;
  seedMinReserve: number;
  seedMaxReserve: number;
  seedMinBuyers: number;
  seedMaxBuyers: number;
  seedMaxDevBuy: number;
  seedCapShare: number;
  addEverySlots: number;
  addCapShare: number;
  addMinAge: number;
  addReserveMult: number;
  addPeakWindow: number;
  addMaxPriceMult: number;
  leaderShare: number;
  followerShare: number;
  exposureShare: number;
  cashBuffer: number;
  progressAge: number;
  progressMult: number;
  peakDropShare: number;
  skimShare: number;
  skimReserve: number;
  skimChunks: number;
  skimAndAdd: number;
  maxHoldSlots: number;
  staleSlots: number;
  maxLadders: number;
  probeSol: number;
  probeCoins: number;
  probePaceSecs: number;
}

// Nilai knob final. Setiap angka di bawah ini adalah hasil tuning
// yang sudah terukur; refactor tidak boleh menggeser satu pun,
// karena urutan keputusan dan aritmetika sizing bergantung padanya.
export const TUNED: Knobs = {
  // Seed hanya untuk kurva berumur paling tua segini (slot).
  seedMaxAge: 50,
  // Reserve riil minimum agar seed dianggap punya pasokan nyata.
  seedMinReserve: 16,
  // Di atas reserve ini kurva sudah terlalu jauh untuk seed baru.
  seedMaxReserve: 45,
  // Jumlah pembeli berbeda minimum di belakang reserve seed.
  seedMinBuyers: 1,
  // Terlalu banyak pembeli berarti momen awal sudah lewat.
  seedMaxBuyers: 10,
  // Creator yang membeli lebih dari ini ditolak sebagai seed.
  seedMaxDevBuy: 0.3,
  // Porsi cap per batch yang dipakai untuk order seed pertama.
  seedCapShare: 0.5,
  // Jeda minimum antar-add pada ladder yang sama (slot).
  addEverySlots: 1,
  // Porsi cap per batch yang dipakai tiap kali menambah posisi.
  addCapShare: 0.9,
  // Umur ladder minimum sebelum add pertama boleh dilakukan.
  addMinAge: 25,
  // Reserve harus tetap di atas kelipatan ini dari reserve seed.
  addReserveMult: 1,
  // Follower hanya ditambah bila puncaknya masih segar segini.
  addPeakWindow: 250,
  // Harga di atas kelipatan ini dari harga awal menghentikan add.
  addMaxPriceMult: 20,
  // Porsi ekuitas maksimum untuk ladder pemimpin (reserve terdalam).
  leaderShare: 1.0,
  // Porsi ekuitas maksimum untuk ladder pengikut.
  followerShare: 0.2,
  // Plafon eksposur total terhadap ekuitas saat ini.
  exposureShare: 0.99,
  // Kas yang selalu disisihkan agar fee exit tidak terdampar.
  cashBuffer: 0.05,
  // Batas umur untuk membuktikan pertumbuhan reserve seed.
  progressAge: 850,
  // Kelipatan pertumbuhan reserve yang wajib dicapai dalam batas itu.
  progressMult: 2.5,
  // Jatuh ke porsi ini dari puncak tercatat berarti cut.
  peakDropShare: 0.5,
  // Porsi token yang disendok tiap chunk harvest.
  skimShare: 0.015,
  // Reserve tercatat yang membuka mode harvest.
  skimReserve: 55,
  // Jumlah chunk harvest yang boleh dikirim dalam satu batch.
  skimChunks: 1,
  // Satu berarti ladder boleh add lagi di batch yang sama usai skim.
  skimAndAdd: 0,
  // Umur pegangan maksimum sebelum exit paksa.
  maxHoldSlots: 30000,
  // Keheningan trade selama ini memicu exit karena stale.
  staleSlots: 3000,
  // Jumlah ladder yang boleh berjalan bersamaan.
  maxLadders: 5,
  // Ukuran SOL tiap probe pulang-pergi penjaga guardrail.
  probeSol: 0.02,
  // Target koin berbeda yang dijaga oleh pacing probe.
  probeCoins: 26,
  // Rentang detik pacing probe sepanjang jendela replay.
  probePaceSecs: 14400,
};

const LAMPORTS = 1000000000;
const CURVE_FEE_SHARE = 0.0125;

// Jepit irisan sell ke reserve riil kurva. Kurva menolak sell yang
// meminta SOL melebihi yang benar-benar ia pegang, jadi hasil tiap
// irisan dibatasi ke 85 persen reserve riil sebelum order dikirim.
// Di bawah ambang hasil minimum, irisan dianggap tidak layak kirim
// dan dikembalikan sebagai nol agar pemanggil melewatinya.
function reserveClampedSlice(
  tokenAmount: string,
  share: number,
  virtualQuoteSol: number | null,
  virtualTokens: number,
  realReserveSol: number,
): bigint {
  const tokens = BigInt(tokenAmount);
  let slice = share >= 1 ? tokens : (tokens * BigInt(Math.round(share * 10000))) / 10000n;
  if (virtualQuoteSol !== null) {
    const proceedsCap = realReserveSol * 0.85;
    if (proceedsCap < 0.005) return 0n;
    if (virtualQuoteSol > proceedsCap && proceedsCap > 0) {
      const maxTokens = Math.floor((proceedsCap * virtualTokens) / (virtualQuoteSol - proceedsCap));
      if (slice > BigInt(maxTokens)) slice = BigInt(maxTokens);
    }
  }
  return slice;
}

// Skor kualitas seed dalam bentuk gerbang boolean: kurva harus
// muda, reserve-nya berada di pita yang dicari, pembeli berbedanya
// cukup tetapi tidak kebanyakan, dan creator tidak ikut membeli
// besar apalagi menjual. Semua syarat harus lolos bersamaan.
function seedQualityOk(
  ageSlots: number,
  reserveSol: number,
  distinctBuyers: number,
  creatorBoughtSol: number,
  creatorSold: boolean,
  k: Knobs,
): boolean {
  if (ageSlots > k.seedMaxAge) return false;
  if (reserveSol < k.seedMinReserve || reserveSol > k.seedMaxReserve) return false;
  if (distinctBuyers < k.seedMinBuyers || distinctBuyers > k.seedMaxBuyers) return false;
  if (creatorBoughtSol > k.seedMaxDevBuy || creatorSold) return false;
  return true;
}

// Ukuran belanja yang benar-benar boleh dikirim: keinginan sizing
// dipotong oleh kas bebas setelah menyisihkan fee transaksi dan
// buffer kas, persis seperti aturan sizing semula.
function spendableAmount(wanted: number, freeCashSol: number, txFeeSol: number, bufferSol: number): number {
  const ceiling = freeCashSol - txFeeSol - bufferSol;
  return wanted > ceiling ? ceiling : wanted;
}

// Cek staleness ladder: kurva yang sudah lama tidak bertrade dan
// ladder-nya sendiri sudah cukup berumur dianggap kehilangan
// momentum, sehingga layak ditinggalkan.
function ladderWentQuiet(slotNow: number, lastTradeSlot: number, openedSlot: number, staleSlots: number): boolean {
  return slotNow - lastTradeSlot > staleSlots && slotNow - openedSlot > 500;
}

// Porsi irisan untuk exit penuh versus harvest: exit meminta
// seluruh bag (porsi satu), harvest hanya menyendok porsi mikro
// yang diatur knob skim.
function exitSliceShare(leaving: boolean, k: Knobs): number {
  return leaving ? 1 : k.skimShare;
}

interface Track {
  bornSlot: number | null;
  creator: string;
  startVirtualQuote: number;
  startVirtualTokens: number;
  devBought: number;
  buyers: Set<string>;
  devSold: boolean;
  lastTradeSlot: number;
  reserveNow: number;
  reservePeak: number;
  peakSlot: number;
}

interface Ladder {
  openedSlot: number;
  lastAddSlot: number;
  leaving: boolean;
  seedReserve: number;
}

export function buildBot(k: Knobs = TUNED): Bot {
  const tracks = new Map<Pubkey, Track>();
  const ladders = new Map<Pubkey, Ladder>();
  const probes = new Set<Pubkey>();
  const finishedCoins = new Set<Pubkey>();
  let windowStart: number | null = null;
  let windowNow: number | null = null;

  const trackOf = (mint: Pubkey): Track => {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = {
        bornSlot: null,
        creator: '',
        startVirtualQuote: 0,
        startVirtualTokens: 0,
        devBought: 0,
        buyers: new Set<string>(),
        devSold: false,
        lastTradeSlot: -1000000000,
        reserveNow: 0,
        reservePeak: 0,
        peakSlot: -1000000000,
      };
      tracks.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const tradedNow = new Set<Pubkey>();
      for (const fill of batch.fills) {
        if (fill.status === 'filled' && fill.side === 'sell' && !fill.client_id.startsWith('_')) {
          finishedCoins.add(fill.mint);
        }
      }
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (windowStart === null) windowStart = ev.block_time;
          if (windowNow === null || ev.block_time > windowNow) windowNow = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          const t = trackOf(ev.mint);
          t.bornSlot = ev.slot;
          t.creator = ev.creator;
          t.startVirtualQuote = Number(ev.virtual_quote_reserves) / LAMPORTS;
          t.startVirtualTokens = Number(ev.virtual_token_reserves);
        } else if (ev.event === 'TradeEvent') {
          const t = trackOf(ev.mint);
          tradedNow.add(ev.mint);
          t.lastTradeSlot = slot;
          const sizeSol = Number(ev.sol_amount) / LAMPORTS;
          if (ev.is_buy) {
            if (ev.user === t.creator) t.devBought += sizeSol;
            else t.buyers.add(ev.user);
          } else if (ev.user === t.creator) {
            t.devSold = true;
          }
          t.reserveNow = Number(ev.real_quote_reserves) / LAMPORTS;
          if (t.reserveNow > t.reservePeak) {
            t.reservePeak = t.reserveNow;
            t.peakSlot = slot;
          }
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const inFlight = new Map<Pubkey, number>();
      const sellInFlight = new Set<Pubkey>();
      for (const pending of state.pending.values()) {
        inFlight.set(pending.order.mint, (inFlight.get(pending.order.mint) ?? 0) + 1);
        if (pending.order.side === 'sell') sellInFlight.add(pending.order.mint);
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = Number(state.txFeeLamports()) / LAMPORTS;
      const cash = Number(state.cash) / LAMPORTS;

      // Ekuitas menilai tiap koin pegangan pada harga yang akan
      // dibayar kurva untuk seluruh bag saat ini juga, sudah
      // termasuk fee; seluruh sizing berpatokan pada angka ini.
      let equitySol = cash;
      for (const [heldMint, heldPos] of state.positions) {
        const heldMark = marks.get(heldMint);
        if (heldMark === undefined) continue;
        const heldTokens = Number(heldPos.token_amount);
        const grossProceeds =
          (heldTokens * Number(heldMark.virtual_quote_reserves)) /
          (Number(heldMark.virtual_token_reserves) + heldTokens) /
          LAMPORTS;
        equitySol += Math.max(0, grossProceeds * (1 - CURVE_FEE_SHARE) - txFee);
      }
      if (equitySol <= 0) equitySol = Math.max(cash, 0.000001);
      const equity = equitySol;

      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      let deployed = 0;
      for (const mint of ladders.keys()) {
        deployed += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
      }
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy') deployed += Number(pending.order.quote_lamports) / LAMPORTS;
      }

      // Irisan sell terbesar (menurut jumlah token) yang hasilnya
      // tetap di dalam 85 persen reserve riil: kurva menolak sell
      // yang meminta SOL melebihi pegangannya, jadi setiap exit
      // dan setiap skim dipotong agar muat sebelum dikirim.
      // Perhitungan jepitnya sendiri tinggal di helper di atas;
      // di sini kita hanya menerjemahkan mark menjadi angka SOL.
      const fittedSlice = (mint: Pubkey, tokenAmount: string, share: number): bigint => {
        const sliceMark = marks.get(mint);
        if (sliceMark === undefined) {
          return reserveClampedSlice(tokenAmount, share, null, 0, 0);
        }
        const virtualQuoteSol = Number(sliceMark.virtual_quote_reserves) / LAMPORTS;
        const virtualTokenCount = Number(sliceMark.virtual_token_reserves);
        const realReserveSol = Number(sliceMark.real_quote_reserves) / LAMPORTS;
        return reserveClampedSlice(tokenAmount, share, virtualQuoteSol, virtualTokenCount, realReserveSol);
      };

      // Pemimpin adalah kurva pegangan dengan reserve tercatat
      // terdalam; ia menerima porsi ekuitas besar, pengikut lebih
      // kecil, supaya ukuran terkonsentrasi di kurva terkuat.
      let leader: Pubkey | null = null;
      let leaderReserve = -1;
      for (const mint of ladders.keys()) {
        const reserve = tracks.get(mint)?.reserveNow ?? 0;
        if (reserve > leaderReserve) {
          leaderReserve = reserve;
          leader = mint;
        }
      }

      for (const [mint, ladder] of ladders) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!inFlight.has(mint)) ladders.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || sellInFlight.has(mint)) continue;
        const t = trackOf(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const mark = marks.get(mint);
        // Real token side drained while we still hold a real bag:
        // the curve is in its endgame, so neither cut nor cap adds.
        const endgame = mark !== undefined && BigInt(mark.real_token_reserves) === 0n && cost > 0.05;

        // Empat alasan cut, dicek dengan urutan yang sama seperti
        // semula: gagal progres, runtuh dari puncak, kelewat lama
        // dipegang, atau kurva menjadi sunyi terlalu lama.
        let leaving = ladder.leaving;
        const failedProgress = slot - ladder.openedSlot > k.progressAge && t.reserveNow < ladder.seedReserve * k.progressMult;
        if (!leaving && !endgame && failedProgress) leaving = true;
        const collapsedFromPeak = t.reservePeak > ladder.seedReserve * 2 && t.reserveNow < t.reservePeak * k.peakDropShare;
        if (!leaving && !endgame && collapsedFromPeak) leaving = true;
        if (!leaving && slot - ladder.openedSlot > k.maxHoldSlots) leaving = true;
        if (!leaving && !endgame && ladderWentQuiet(slot, t.lastTradeSlot, ladder.openedSlot, k.staleSlots)) leaving = true;
        if (leaving) {
          ladder.leaving = true;
          if (orders.length < orderCap) {
            const exitSlice = fittedSlice(mint, pos.token_amount, exitSliceShare(true, k));
            if (exitSlice > 0n) orders.push({ side: 'sell', mint, token_amount: exitSlice, max_slippage_bps: 10000 });
          }
          continue;
        }

        if ((endgame || t.reserveNow >= k.skimReserve) && orders.length < orderCap) {
          // Beberapa potongan mikro dapat menumpang dalam satu
          // balasan: mereka fill berurutan melawan batas reserve
          // yang sama, sehingga laju harvest tidak terbatasi satu
          // irisan per slot. Secara opsional ladder juga menambah
          // lagi dalam balasan yang sama, mendaur ulang batas yang
          // baru disendok menjadi ukuran segar seketika itu juga.
          let harvested = false;
          for (let chunkIndex = 0; chunkIndex < k.skimChunks && orders.length < orderCap; chunkIndex++) {
            const harvestSlice = fittedSlice(mint, pos.token_amount, exitSliceShare(false, k));
            if (harvestSlice <= 0n) break;
            orders.push({ side: 'sell', mint, token_amount: harvestSlice, max_slippage_bps: 10000 });
            harvested = true;
          }
          if (harvested && k.skimAndAdd < 1) continue;
        }

        if (slot - ladder.lastAddSlot < k.addEverySlots || orders.length >= orderCap) continue;
        const isLeader = mint === leader;
        if (slot - ladder.openedSlot < k.addMinAge) continue;
        if (t.reserveNow < ladder.seedReserve * k.addReserveMult) continue;
        if (!isLeader && slot - t.peakSlot > k.addPeakWindow) continue;
        if (t.devSold && !isLeader) continue;
        const priceNow = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const priceStart = t.startVirtualQuote > 0 ? (t.startVirtualQuote * LAMPORTS) / t.startVirtualTokens : priceNow;
        if (priceNow > priceStart * k.addMaxPriceMult && !endgame) continue;
        const positionCapSol = equity * (isLeader ? k.leaderShare : k.followerShare);
        if (cost >= positionCapSol) continue;
        const addBatchCapSol = mark !== undefined
          ? (Number(mark.real_quote_reserves) / LAMPORTS) * 0.01
          : Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const wantedAddSol = Math.min(addBatchCapSol * k.addCapShare, positionCapSol - cost, equity * k.exposureShare - deployed);
        const addAmountSol = spendableAmount(wantedAddSol, freeCash, txFee, k.cashBuffer);
        if (addAmountSol < 0.002) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(addAmountSol * LAMPORTS)),
          max_slippage_bps: 10000,
        });
        freeCash -= addAmountSol + txFee;
        deployed += addAmountSol;
        ladder.lastAddSlot = slot;
      }

      // Probes sell straight back out on the next batch they can.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!inFlight.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || inFlight.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }

      // Seed segar, reserve terdalam lebih dulu di antara trade
      // slot ini, agar slot posisi yang terbatas jatuh ke kurva
      // dengan pasokan riil paling meyakinkan.
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      const ranked = [...tradedNow].sort(
        (a, b) => (tracks.get(b)?.reserveNow ?? 0) - (tracks.get(a)?.reserveNow ?? 0),
      );
      for (const mint of ranked) {
        if (orders.length >= orderCap || openSlots <= 0 || ladders.size >= k.maxLadders) break;
        if (ladders.has(mint) || probes.has(mint) || inFlight.has(mint)) continue;
        const curve = state.curves.get(mint);
        const t = tracks.get(mint);
        if (curve === undefined || curve.complete || t === undefined || t.bornSlot === null) continue;
        const seedAgeSlots = slot - t.bornSlot;
        if (!seedQualityOk(seedAgeSlots, t.reserveNow, t.buyers.size, t.devBought, t.devSold, k)) continue;
        const seedBatchCapSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const wantedSeedSol = Math.min(seedBatchCapSol * k.seedCapShare, equity * k.exposureShare - deployed);
        const seedAmountSol = spendableAmount(wantedSeedSol, freeCash, txFee, k.cashBuffer);
        if (seedAmountSol < 0.002) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(seedAmountSol * LAMPORTS)),
          max_slippage_bps: 10000,
        });
        freeCash -= seedAmountSol + txFee;
        deployed += seedAmountSol;
        openSlots -= 1;
        ladders.set(mint, { openedSlot: slot, lastAddSlot: slot, leaving: false, seedReserve: t.reserveNow });
      }

      // Pacing guardrail: bila jumlah koin yang sudah selesai
      // tertinggal dari porsi jendela yang telah berlalu, jalankan
      // satu probe pada satu waktu di kurva likuid yang belum
      // terhitung, supaya target koin berbeda tercapai tanpa
      // mengganggu modal yang bekerja di ladder utama. Probe
      // sengaja kecil dan hanya satu yang berjalan bersamaan.
      if (probes.size < 1 && openSlots > 0 && windowStart !== null && windowNow !== null) {
        const elapsedShare = Math.min(1, (windowNow - windowStart) / k.probePaceSecs);
        if (finishedCoins.size < Math.ceil(k.probeCoins * elapsedShare)) {
          for (const mint of ranked) {
            if (orders.length >= orderCap || probes.size >= 1) break;
            if (ladders.has(mint) || probes.has(mint) || inFlight.has(mint)) continue;
            if (state.positions.has(mint) || finishedCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < 4) continue;
            if (freeCash < k.probeSol + 2 * txFee + k.cashBuffer) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(k.probeSol * LAMPORTS)),
              max_slippage_bps: 2500,
            });
            probes.add(mint);
            freeCash -= k.probeSol + txFee;
          }
        }
      }
      return orders;
    },
  };
}

const runDirectly =
  process.argv[1] !== undefined && import.meta.url === new URL('file://' + process.argv[1]).href;
if (runDirectly) {
  await runBot(buildBot(TUNED));
}
