import { 
  Connection, 
  Keypair, 
  PublicKey, 
  Transaction,
  SystemProgram,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL
} from '@solana/web3.js'
import bs58 from 'bs58'
import { readFileSync } from 'fs'
import { CONFIG } from './config'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// Configuration for SOL consolidation
const SOL_CONFIG = {
  RESERVE_SOL_PER_SENDER: 0.0009,  // Keep 0.001 SOL for fees
  MIN_SOL_TO_SEND: 0.002,         // Only send if wallet has at least 0.002 SOL
}

// ✅ CAMBIAR ESTA DIRECCIÓN POR TU WALLET DESTINO
const DESTINATION_ADDRESS = '4KDKE2CHZYzHuPF4zsiZbBnCBFCtTNiAJUpqw8keqr5j' // ⭐ Reemplazar con tu dirección

// Load sender wallets (private keys)
function loadSenderWallets(filename: string): Keypair[] {
  try {
    const walletKeys = JSON.parse(readFileSync(filename, 'utf8')) as string[]
    return walletKeys.map(key => Keypair.fromSecretKey(bs58.decode(key)))
  } catch (e) {
    console.log(`❌ Error loading ${filename}:`, e)
    return []
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// MAIN - SOL CONSOLIDATOR (MANY TO ONE)
// ═══════════════════════════════════════════════════════════════════════════
async function main() {
  console.log('🔄 SOL Consolidator - Many to One Transfer')
  console.log('━'.repeat(60))
  console.log(`RPC: ${CONFIG.RPC_URL}`)
  console.log(`Destination: ${DESTINATION_ADDRESS}`)
  console.log(`Reserve per sender: ${SOL_CONFIG.RESERVE_SOL_PER_SENDER} SOL`)
  console.log(`Minimum to send: ${SOL_CONFIG.MIN_SOL_TO_SEND} SOL`)
  console.log('━'.repeat(60) + '\n')

  
  const connection = new Connection(CONFIG.RPC_URL, 'confirmed')
  const destinationPubkey = new PublicKey(DESTINATION_ADDRESS)
  
  // Load sender wallets
  const senderWallets = loadSenderWallets('./batch2.json')
  
  if (senderWallets.length === 0) {
    console.log('❌ No sender wallets found in wallets.json')
    return
  }
  
  console.log(`📤 Total wallets to check: ${senderWallets.length}`)
  console.log(`📥 Destination wallet: ${DESTINATION_ADDRESS}\n`)
  
  // Get initial destination balance
  const initialDestBalance = await connection.getBalance(destinationPubkey)
  const initialDestSOL = initialDestBalance / LAMPORTS_PER_SOL
  console.log(`💰 Initial destination balance: ${initialDestSOL.toFixed(6)} SOL\n`)
  
  let totalSent = 0
  let totalFailed = 0
  let totalSolSent = 0
  let walletsWithSol = 0
  let walletsProcessed = 0
  
  console.log('🔄 Processing wallets...')
  console.log('─'.repeat(60))
  
  // Process each sender wallet
  for (let i = 0; i < senderWallets.length; i++) {
    const sender = senderWallets[i]
    const senderAddress = sender.publicKey.toBase58()
    
    try {
      // Get SOL balance
      const balanceLamports = await connection.getBalance(sender.publicKey)
      const balanceSOL = balanceLamports / LAMPORTS_PER_SOL
      
      console.log(`\n💼 Wallet ${i + 1}/${senderWallets.length}: ${senderAddress.slice(0, 8)}...${senderAddress.slice(-8)}`)
      console.log(`   💰 Balance: ${balanceSOL.toFixed(6)} SOL`)
      
      // Skip if balance is too low
      if (balanceSOL < SOL_CONFIG.MIN_SOL_TO_SEND) {
        console.log(`   ⚪ Skipping (below minimum ${SOL_CONFIG.MIN_SOL_TO_SEND} SOL)`)
        continue
      }
      
      walletsWithSol++
      
      // Calculate how much SOL to send (keep reserve for fees)
      const estimatedTxFee = 0.000005 // ~5000 lamports
      const solToSend = balanceSOL - SOL_CONFIG.RESERVE_SOL_PER_SENDER - estimatedTxFee
      
      if (solToSend <= 0) {
        console.log(`   ⚠️  Not enough SOL after fees (would send ${solToSend.toFixed(6)} SOL)`)
        continue
      }
      
      const lamportsToSend = Math.floor(solToSend * LAMPORTS_PER_SOL)
      
      console.log(`   📤 Sending: ${solToSend.toFixed(6)} SOL`)
      console.log(`   💳 Will keep: ${SOL_CONFIG.RESERVE_SOL_PER_SENDER} SOL for fees`)
      
      // Create and send transaction
      try {
        const transaction = new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: sender.publicKey,
            toPubkey: destinationPubkey,
            lamports: lamportsToSend,
          })
        )
        
        console.log(`   🚀 Sending transaction...`)
        
        const signature = await sendAndConfirmTransaction(
          connection,
          transaction,
          [sender],
          {
            skipPreflight: false,
            commitment: 'confirmed'
          }
        )
        
        console.log(`   ✅ SUCCESS! Sent ${solToSend.toFixed(6)} SOL`)
        console.log(`   📝 Signature: ${signature.slice(0, 20)}...`)
        
        totalSent++
        totalSolSent += solToSend
        walletsProcessed++
        
        // Check remaining balance to confirm
        const remainingBalance = await connection.getBalance(sender.publicKey)
        const remainingSOL = remainingBalance / LAMPORTS_PER_SOL
        console.log(`   💳 Remaining balance: ${remainingSOL.toFixed(6)} SOL`)
        
      } catch (txError: any) {
        console.log(`   ❌ Transaction failed: ${txError.message}`)
        totalFailed++
      }
      
      // Small delay between transactions
      await sleep(1000)
      
    } catch (balanceError: any) {
      console.log(`   ❌ Error checking balance: ${balanceError.message}`)
      totalFailed++
    }
  }
  
  // Get final destination balance
  console.log('\n' + '─'.repeat(60))
  console.log('⏳ Checking final destination balance...')
  
  const finalDestBalance = await connection.getBalance(destinationPubkey)
  const finalDestSOL = finalDestBalance / LAMPORTS_PER_SOL
  const totalReceived = finalDestSOL - initialDestSOL
  
  // Final summary
  console.log('\n' + '═'.repeat(60))
  console.log('📊 CONSOLIDATION SUMMARY')
  console.log('═'.repeat(60))
  console.log(`📂 Total wallets checked: ${senderWallets.length}`)
  console.log(`💰 Wallets with SOL: ${walletsWithSol}`)
  console.log(`✅ Successful transfers: ${totalSent}`)
  console.log(`❌ Failed transfers: ${totalFailed}`)
  console.log(`📤 Total SOL sent: ${totalSolSent.toFixed(6)} SOL`)
  console.log(`📥 Total SOL received: ${totalReceived.toFixed(6)} SOL`)
  
  console.log('\n💰 Destination wallet:')
  console.log(`   Initial balance: ${initialDestSOL.toFixed(6)} SOL`)
  console.log(`   Final balance: ${finalDestSOL.toFixed(6)} SOL`)
  console.log(`   Net gain: ${totalReceived.toFixed(6)} SOL`)
  
  if (totalSent > 0) {
    console.log(`\n📊 Average per transfer: ${(totalSolSent / totalSent).toFixed(6)} SOL`)
    const successRate = (totalSent / (totalSent + totalFailed)) * 100
    console.log(`📈 Success rate: ${successRate.toFixed(1)}%`)
  }
  
  // Show sample of processed wallets final balances
  if (walletsProcessed > 0) {
    console.log('\n💳 Sample final balances of processed wallets:')
    let sampleCount = 0
    
    for (let i = 0; i < Math.min(5, senderWallets.length); i++) {
      const wallet = senderWallets[i]
      const balance = await connection.getBalance(wallet.publicKey)
      const balanceSOL = balance / LAMPORTS_PER_SOL
      
      console.log(`   ${wallet.publicKey.toBase58().slice(0, 8)}...: ${balanceSOL.toFixed(6)} SOL`)
      sampleCount++
    }
    
    if (senderWallets.length > 5) {
      console.log(`   ... and ${senderWallets.length - 5} more wallets`)
    }
  }
  
  console.log('\n✅ SOL consolidation complete!')
}

main().catch(e => {
  console.error('💥 Fatal error:', e)
  process.exit(1)
})