import { Connection, PublicKey, Keypair } from '@solana/web3.js'
import {
  getAssociatedTokenAddressSync,
  getMint,
} from '@solana/spl-token'
import bs58 from 'bs58'
import { readFileSync } from 'fs'

// -----------------------------
// CLI args
// -----------------------------
function getArg(flag: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1]
  return fallback
}

const RPC_URL = getArg('--rpc', 'https://api.mainnet-beta.solana.com')!
const MINT_STR = getArg('--mint')
const FILE = getArg('--file')

if (!MINT_STR || !FILE) {
  console.error('Uso: ts-node balances.ts --mint <TOKEN_MINT> --file <wallets.json> [--rpc <URL>]')
  process.exit(1)
}

// -----------------------------
// Helpers
// -----------------------------

/** Intenta interpretar un string como:
 *  - PublicKey base58 directa
 *  - PrivateKey base58 (64 bytes) y deriva el publicKey
 */
function toPublicKeyFromString(s: string): PublicKey {
  // Primero intentemos como PublicKey directa
  try {
    return new PublicKey(s)
  } catch {
    // Si falla, intentamos como secret key base58
    try {
      const raw = bs58.decode(s)
      // Secret key suele ser 64 bytes; a veces 32 si es seed/ed25519 compat.
      // Keypair.fromSecretKey valida el largo adecuado.
      const kp = Keypair.fromSecretKey(raw)
      return kp.publicKey
    } catch (e) {
      throw new Error(`Entrada no válida (ni public key ni private key base58): ${s}`)
    }
  }
}

/** Divide un array en chunks */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

function formatUi(amountRaw: bigint, decimals: number): string {
  const neg = amountRaw < 0n ? '-' : ''
  const s = (neg ? -amountRaw : amountRaw).toString()
  if (decimals === 0) return neg + s
  const pad = s.padStart(decimals + 1, '0')
  const i = pad.length - decimals
  const intPart = pad.slice(0, i)
  let frac = pad.slice(i).replace(/0+$/, '')
  return neg + intPart + (frac ? '.' + frac : '')
}

// -----------------------------
// Main
// -----------------------------
async function main() {
  const connection = new Connection(RPC_URL, 'confirmed')
  const mint = new PublicKey(MINT_STR!)

  // Carga wallets.json (array de strings)
  const rawList = JSON.parse(readFileSync(FILE!, 'utf8')) as string[]
  if (!Array.isArray(rawList) || rawList.length === 0) {
    throw new Error('El archivo no contiene un array con wallets')
  }

  // Derivar public keys
  const owners: PublicKey[] = rawList.map((s, i) => {
    const trimmed = (s || '').trim().replace(/^\s*"+|"+\s*$/g, '')
    if (!trimmed) throw new Error(`Entrada vacía en índice ${i}`)
    return toPublicKeyFromString(trimmed)
  })

  // Obtener decimales del mint
  const mintInfo = await getMint(connection, mint)
  const decimals = mintInfo.decimals

  // Derivar ATAs
  const atas = owners.map(owner => getAssociatedTokenAddressSync(mint, owner))

  let totalRaw = 0n
  const results: { owner: PublicKey; ata: PublicKey; raw: bigint }[] = []

  // Procesar en chunks para evitar rate limit
  const chunks = chunk(atas.map((ata, idx) => ({ ata, idx })), 20)

  for (const c of chunks) {
    // getMultipleAccountsInfo en lote
    const infos = await connection.getMultipleAccountsInfo(c.map(x => x.ata))
    for (let i = 0; i < c.length; i++) {
      const { idx, ata } = c[i]
      const info = infos[i]
      let raw = 0n

      if (info) {
        // Si existe la ATA, podemos llamar getTokenAccountBalance que ya te da amount y decimals.
        // (Llamada individual para exactitud; como ya filtramos con getMultipleAccountsInfo,
        // este extra call sólo se hace para las que existen)
        try {
          const bal = await connection.getTokenAccountBalance(ata)
          raw = BigInt(bal.value.amount)
        } catch {
          raw = 0n
        }
      } else {
        // Si no existe la ATA, balance 0
        raw = 0n
      }

      totalRaw += raw
      results.push({ owner: owners[idx], ata, raw })
    }
  }

  // Output
  console.log('==============================================')
  console.log(`Mint: ${mint.toBase58()}  (decimals=${decimals})`)
  console.log(`RPC : ${RPC_URL}`)
  console.log('----------------------------------------------')
  for (const r of results) {
    const ui = formatUi(r.raw, decimals)
    console.log(`${r.owner.toBase58()}  →  ${ui}`)
  }
  console.log('----------------------------------------------')
  console.log(`TOTAL: ${formatUi(totalRaw, decimals)}\n`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})