import { Raydium } from '@raydium-io/raydium-sdk-v2'
import { Connection, Keypair } from '@solana/web3.js'
import bs58 from 'bs58'
import * as dotenv from 'dotenv'

dotenv.config()

// ═══════════════════════════════════════════════════════════════════════════
// VALIDATION & SAFETY CHECKS
// ═══════════════════════════════════════════════════════════════════════════
if (!process.env.RPC_URL || !process.env.OWNER_KEY) {
  throw new Error('❌ Faltan variables de entorno críticas (RPC_URL o OWNER_KEY) en el archivo .env')
}

// ═══════════════════════════════════════════════════════════════════════════
// CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════
export const CONFIG = {
  // RPC endpoint (Desde .env)
  RPC_URL: process.env.RPC_URL,
  
  // Addresses (Pueden venir del .env o fallbaks si son fijas para pruebas)
  POOL_ID: process.env.POOL_ID || 'BduSCZx7o4LA8fTAKdWNLUvH7jpc7VA9o2AhtdyQRD1S', 
  TOKEN_ADDRESS: process.env.TOKEN_ADDRESS || '8pZ4xheNrdqSB649QfuNGAeqswWnAG3L46xibxshuBw',
  
  // Key privada (Desde .env - NUNCA hardcoded)
  DEPLOYER_KEY: process.env.OWNER_KEY,
  
  // Jito configuration
  JITO_BLOCK_ENGINE: 'ny.mainnet.block-engine.jito.wtf',
  JITO_TIP_AMOUNT: 10000000, // 0.01 SOL en lamports
  TIP_AMOUNT: 0.0001, // SOL (para compatibilidad)
  
  // Transaction settings
  PRIORITY_FEE: 50_000,
  COMPUTE_UNITS: 400_000,
}

// Generar Keypair desde la variable de entorno
export const deployerKeypair = Keypair.fromSecretKey(
  bs58.decode(CONFIG.DEPLOYER_KEY)
)

export const connection = new Connection(CONFIG.RPC_URL, 'confirmed')

export async function loadConfig(params?: { loadToken?: boolean }) {
  const raydium = await Raydium.load({
    owner: deployerKeypair,
    connection,
    disableFeatureCheck: true,
    disableLoadToken: !params?.loadToken,
    blockhashCommitment: 'finalized',
  })

  return {
    raydium,
    txVersion: 'v0' as any,
    connection
  }
}