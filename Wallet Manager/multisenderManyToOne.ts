import { 
    Connection, 
    Keypair, 
    PublicKey, 
    Transaction,
    sendAndConfirmTransaction
  } from '@solana/web3.js'
  import { 
    getAssociatedTokenAddressSync,
    createAssociatedTokenAccountIdempotentInstruction,
    createTransferInstruction,
    TOKEN_PROGRAM_ID
  } from '@solana/spl-token'
  import BN from 'bn.js'
  import bs58 from 'bs58'
  import { readFileSync } from 'fs'
  import { CONFIG } from './config'
  
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
  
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
  
  // Load receiver addresses (public keys)
  function loadReceiverAddresses(filename: string): PublicKey[] {
    try {
      const addresses = JSON.parse(readFileSync(filename, 'utf8')) as string[]
      return addresses.map(addr => new PublicKey(addr))
    } catch (e) {
      console.log(`❌ Error loading ${filename}:`, e)
      return []
    }
  }
  
  // Get token balance
  async function getTokenBalance(
    connection: Connection,
    wallet: PublicKey,
    tokenMint: PublicKey
  ): Promise<{ balance: BN, decimals: number, ata: PublicKey }> {
    const ata = getAssociatedTokenAddressSync(tokenMint, wallet)
    
    try {
      const tokenAccount = await connection.getTokenAccountBalance(ata)
      return {
        balance: new BN(tokenAccount.value.amount),
        decimals: tokenAccount.value.decimals,
        ata
      }
    } catch {
      return {
        balance: new BN(0),
        decimals: 9,
        ata
      }
    }
  }
  
  // ═══════════════════════════════════════════════════════════════════════════
  // MAIN - ALL SENDERS TO EACH RECEIVER VERSION
  // ═══════════════════════════════════════════════════════════════════════════
  async function main() {
    console.log('🚀 Multi-Sender Token Distributor (All to One)')
    console.log('━'.repeat(60))
    console.log(`Token: ${CONFIG.TOKEN_ADDRESS}`)
    console.log('━'.repeat(60) + '\n')
    
    const connection = new Connection(CONFIG.RPC_URL, 'confirmed')
    const tokenMint = new PublicKey(CONFIG.TOKEN_ADDRESS)
    
    // Load wallets
    const senderWallets = loadSenderWallets('./wallets.json')
    const receiverAddresses = loadReceiverAddresses('./walletReceiver.json')
    
    if (senderWallets.length === 0) {
      console.log('❌ No sender wallets found')
      return
    }
    
    if (receiverAddresses.length === 0) {
      console.log('❌ No receiver addresses found')
      return
    }
    
    console.log(`📤 Total Senders: ${senderWallets.length}`)
    console.log(`📥 Total Receivers: ${receiverAddresses.length}`)
    console.log(`📊 Mode: All ${senderWallets.length} senders → Each receiver\n`)
    
    // Get all sender balances first
    console.log('💰 Checking sender balances...')
    const senderInfo = new Map<string, { keypair: Keypair, balance: BN, decimals: number, ata: PublicKey }>()
    
    for (const sender of senderWallets) {
      const balance = await getTokenBalance(connection, sender.publicKey, tokenMint)
      if (balance.balance.gt(new BN(0))) {
        senderInfo.set(sender.publicKey.toBase58(), {
          keypair: sender,
          ...balance
        })
        console.log(`  ${sender.publicKey.toBase58()}: ${balance.balance.toNumber() / Math.pow(10, balance.decimals)} tokens`)
      }
    }
    
    console.log(`\n✅ Found ${senderInfo.size} senders with tokens`)
    
    // Show distribution plan
    console.log('\n📋 Distribution Plan:')
    console.log('─'.repeat(60))
    
    let totalSent = 0
    let totalFailed = 0
    
    // Process each receiver with ALL senders
    for (let receiverIndex = 0; receiverIndex < receiverAddresses.length; receiverIndex++) {
      const receiverAddress = receiverAddresses[receiverIndex]
      const receiverAta = getAssociatedTokenAddressSync(tokenMint, receiverAddress)
      
      console.log(`\n📥 Receiver ${receiverIndex + 1}/${receiverAddresses.length}: ${receiverAddress.toBase58()}`)
      console.log(`  📤 Will receive from: ${senderInfo.size} senders`)
      
      // Check if receiver ATA exists
      let receiverAtaExists = false
      try {
        const ataInfo = await connection.getAccountInfo(receiverAta)
        receiverAtaExists = ataInfo !== null
      } catch {}
      
      console.log(`  💳 Receiver ATA exists: ${receiverAtaExists ? 'Yes' : 'No (will be created)'}`)
      console.log(`\n  Starting transfers...`)
      console.log('  ' + '─'.repeat(56))
      
      let successCount = 0
      let failCount = 0
      let totalReceived = new BN(0)
      let senderIndex = 0
      
      // Process ALL senders for this receiver
      for (const [senderPubkey, info] of senderInfo) {
        senderIndex++
        
        // Skip if sender has no balance left
        if (info.balance.eq(new BN(0))) {
          console.log(`  [${senderIndex}/${senderInfo.size}] ${senderPubkey.slice(0, 8)}... → ⚠️  Already sent all tokens`)
          continue
        }
        
        try {
          process.stdout.write(`  [${senderIndex}/${senderInfo.size}] ${senderPubkey.slice(0, 8)}... → `)
          
          // Check SOL balance for fees
          const solBalance = await connection.getBalance(info.keypair.publicKey)
          if (solBalance < 0.003 * 1e9) {
            console.log(`❌ Insufficient SOL for fees`)
            failCount++
            continue
          }
          
          const transaction = new Transaction()
          
          // Create ATA if needed (only the first successful sender should create it)
          if (!receiverAtaExists) {
            transaction.add(
              createAssociatedTokenAccountIdempotentInstruction(
                info.keypair.publicKey,
                receiverAta,
                receiverAddress,
                tokenMint
              )
            )
            receiverAtaExists = true
          }
          
          // Send all tokens from this sender
          const amountToSend = info.balance
          
          transaction.add(
            createTransferInstruction(
              info.ata,
              receiverAta,
              info.keypair.publicKey,
              amountToSend.toNumber()
            )
          )
          
          // Send transaction
          const signature = await sendAndConfirmTransaction(
            connection,
            transaction,
            [info.keypair],
            {
              skipPreflight: false,
              commitment: 'confirmed'
            }
          )
          
          console.log(`✅ Sent ${amountToSend.toNumber() / Math.pow(10, info.decimals)} tokens`)
          console.log(`      Signature: ${signature.slice(0, 20)}...`)
          
          // Update sender balance to 0
          info.balance = new BN(0)
          totalReceived = totalReceived.add(amountToSend)
          successCount++
          
          // Small delay between transfers
          await sleep(500)
          
        } catch (e: any) {
          console.log(`❌ Error: ${e.message}`)
          failCount++
        }
      }
      
      console.log('  ' + '─'.repeat(56))
      console.log(`  📊 Results: ${successCount} successful, ${failCount} failed`)
      if (totalReceived.gt(new BN(0))) {
        const decimals = Array.from(senderInfo.values())[0]?.decimals || 9
        console.log(`  💰 Total received: ${totalReceived.toNumber() / Math.pow(10, decimals)} tokens`)
      }
      
      totalSent += successCount
      totalFailed += failCount
      
      // If there are more receivers, ask if should continue
      if (receiverIndex < receiverAddresses.length - 1) {
        console.log(`\n⚠️  Note: All senders have been emptied. Remaining receivers won't receive tokens.`)
        console.log(`    Skipping remaining ${receiverAddresses.length - receiverIndex - 1} receivers...`)
        break
      }
    }
    
    // Final summary
    console.log('\n' + '═'.repeat(60))
    console.log('📊 FINAL SUMMARY')
    console.log('═'.repeat(60))
    console.log(`✅ Total successful transfers: ${totalSent}`)
    console.log(`❌ Total failed transfers: ${totalFailed}`)
    console.log(`📤 Total senders used: ${senderInfo.size}`)
    console.log(`📥 Receivers processed: 1`)
    
    // Show final receiver balance
    console.log('\n💰 Checking receiver balance...')
    const firstReceiver = receiverAddresses[0]
    const balance = await getTokenBalance(connection, firstReceiver, tokenMint)
    console.log(`  ${firstReceiver.toBase58()}: ${balance.balance.toNumber() / Math.pow(10, balance.decimals)} tokens`)
    
    console.log('\n✅ Distribution complete!')
  }
  
  main().catch(e => {
    console.error('Fatal error:', e)
    process.exit(1)
  })