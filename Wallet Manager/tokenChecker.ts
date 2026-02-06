import { Connection, Keypair, PublicKey } from '@solana/web3.js'
import { getAssociatedTokenAddressSync } from '@solana/spl-token'
import bs58 from 'bs58'
import { readFileSync } from 'fs'
import { CONFIG } from './config' // Importamos la configuración centralizada

// ✅ CONFIGURACIÓN (Tomada de config.ts / .env)
const TOKEN_ADDRESS = CONFIG.TOKEN_ADDRESS
const RPC_URL = CONFIG.RPC_URL
const WALLETS_FILE = './wallets.json' // Ruta al archivo JSON con las claves privadas

// Validación rápida para no correr si faltan datos
if (!TOKEN_ADDRESS || !RPC_URL) {
  console.error('❌ Error: Falta TOKEN_ADDRESS o RPC_URL en la configuración (.env o config.ts)');
  process.exit(1);
}

async function checkWalletTokenBalances() {
  console.log('🔍 Wallet Token Balance Checker')
  console.log('━'.repeat(60))
  console.log(`📍 Token: ${TOKEN_ADDRESS}`)
  console.log(`🌐 RPC: ${RPC_URL}`)
  console.log(`📁 Wallets file: ${WALLETS_FILE}`)
  console.log('━'.repeat(60))

  const connection = new Connection(RPC_URL, 'confirmed')

  // Load wallets from JSON
  let walletKeys: string[] = []
  try {
    const fileContent = readFileSync(WALLETS_FILE, 'utf8')
    walletKeys = JSON.parse(fileContent) as string[]
    console.log(`\n📂 Loaded ${walletKeys.length} wallets\n`)
  } catch (error) {
    console.error('❌ Error reading wallets file:', error)
    console.log('\n💡 Make sure your wallets.json file exists and looks like this:')
    console.log('["private_key_1", "private_key_2", "private_key_3"]')
    return
  }

  if (walletKeys.length === 0) {
    console.log('⚠️ No wallets found in the file')
    return
  }

  let totalTokens = 0
  let walletsWithTokens = 0
  let walletsWithSol = 0
  let totalSol = 0
  let tokenDecimals = 9

  console.log('🔄 Checking balances...\n')

  // Check each wallet
  for (let i = 0; i < walletKeys.length; i++) {
    try {
      // Manejo de posibles claves mal formadas o strings vacíos
      if (!walletKeys[i]) continue;
      
      const wallet = Keypair.fromSecretKey(bs58.decode(walletKeys[i]))
      const walletAddress = wallet.publicKey.toBase58()
      
      console.log(`📄 Wallet ${i + 1}/${walletKeys.length}: ${walletAddress.slice(0, 8)}...${walletAddress.slice(-8)}`)
      
      // Check SOL balance
      const solBalance = await connection.getBalance(wallet.publicKey)
      const solAmount = solBalance / 1e9
      console.log(`   💰 SOL: ${solAmount.toFixed(6)} SOL`)
      
      if (solAmount > 0) {
        walletsWithSol++
        totalSol += solAmount
      }
      
      // Get Associated Token Account
      const ata = getAssociatedTokenAddressSync(
        new PublicKey(TOKEN_ADDRESS),
        wallet.publicKey
      )

      // Check token balance
      try {
        const tokenAccount = await connection.getTokenAccountBalance(ata)
        const balance = Number(tokenAccount.value.amount)
        const uiAmount = Number(tokenAccount.value.uiAmountString || '0')
        
        // Update decimals from first account with tokens
        if (balance > 0 && tokenDecimals === 9) {
          tokenDecimals = tokenAccount.value.decimals
        }

        if (balance > 0) {
          console.log(`   🪙 Tokens: ${uiAmount.toLocaleString()} tokens`)
          console.log(`   📊 Base units: ${balance.toLocaleString()}`)
          totalTokens += uiAmount
          walletsWithTokens++
        } else {
          console.log(`   🪙 Tokens: 0`)
        }
      } catch (ataError) {
        // Es normal si la cuenta nunca tuvo tokens (Token Account not found)
        console.log(`   🪙 Tokens: 0 (No token account)`)
      }

      console.log('') // Empty line

    } catch (error) {
      console.error(`❌ Error processing wallet ${i + 1}:`, error)
      console.log('')
    }
  }

  // Final Summary
  console.log('━'.repeat(60))
  console.log('📊 FINAL SUMMARY')
  console.log('━'.repeat(60))
  
  // SOL Summary
  console.log('💰 SOL Balances:')
  console.log(`   Total wallets checked: ${walletKeys.length}`)
  console.log(`   Wallets with SOL: ${walletsWithSol}`)
  console.log(`   Total SOL: ${totalSol.toFixed(6)} SOL`)
  console.log(`   Average SOL per wallet with SOL: ${walletsWithSol > 0 ? (totalSol / walletsWithSol).toFixed(6) : '0'} SOL`)
  
  console.log('')
  
  // Token Summary
  console.log('🪙 Token Balances:')
  console.log(`   Token address: ${TOKEN_ADDRESS}`)
  console.log(`   Token decimals: ${tokenDecimals}`)
  console.log(`   Wallets with tokens: ${walletsWithTokens}`)
  console.log(`   Wallets without tokens: ${walletKeys.length - walletsWithTokens}`)
  console.log(`   Total tokens: ${totalTokens.toLocaleString()}`)
  console.log(`   Average tokens per wallet with tokens: ${walletsWithTokens > 0 ? (totalTokens / walletsWithTokens).toFixed(6) : '0'}`)
  
  console.log('━'.repeat(60))
  
  // Distribution summary
  if (walletsWithTokens > 0) {
    console.log('📈 Distribution:')
    console.log(`   ${((walletsWithTokens / walletKeys.length) * 100).toFixed(1)}% of wallets have tokens`)
    console.log(`   ${((walletsWithSol / walletKeys.length) * 100).toFixed(1)}% of wallets have SOL`)
  }
}

// Run the checker
checkWalletTokenBalances().catch(error => {
  console.error('💥 Fatal error:', error)
  process.exit(1)
})