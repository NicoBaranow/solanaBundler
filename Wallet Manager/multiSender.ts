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
  import { CONFIG } from '../Pool Bundler/config'
  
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
  ): Promise<{ amount: BN, decimals: number, ata: PublicKey }> {
    const ata = getAssociatedTokenAddressSync(tokenMint, wallet)
    
    try {
      const tokenAccount = await connection.getTokenAccountBalance(ata)
      return {
        amount: new BN(tokenAccount.value.amount),
        decimals: tokenAccount.value.decimals,
        ata
      }
    } catch {
      return {
        amount: new BN(0),
        decimals: 9,
        ata
      }
    }
  }
  
  // ═══════════════════════════════════════════════════════════════════════════
  // MAIN - DISTRIBUTED VERSION
  // ═══════════════════════════════════════════════════════════════════════════
  async function main() {
    console.log('🚀 Distributed Token Multisender')
    console.log('━'.repeat(60))
    console.log(`Token: ${CONFIG.TOKEN_ADDRESS}`)
    console.log('━'.repeat(60) + '\n')
    
    const connection = new Connection(CONFIG.RPC_URL, 'confirmed')
    const tokenMint = new PublicKey(CONFIG.TOKEN_ADDRESS)
    
    // Load wallets
    const senderWallets = loadSenderWallets('./batch1.json')
    const allReceiverAddresses = loadReceiverAddresses('./batch2Public.json')
    
    if (senderWallets.length === 0) {
      console.log('❌ No sender wallets found')
      return
    }
    
    if (allReceiverAddresses.length === 0) {
      console.log('❌ No receiver addresses found')
      return
    }
    
    console.log(`📤 Total Senders: ${senderWallets.length}`)
    console.log(`📥 Total Receivers: ${allReceiverAddresses.length}`)
    
    // Calculate receivers per sender
    const receiversPerSender = Math.ceil(allReceiverAddresses.length / senderWallets.length)
    console.log(`📊 Receivers per sender: ~${receiversPerSender}\n`)
    
    // Show distribution plan
    console.log('📋 Distribution Plan:')
    console.log('─'.repeat(60))
    
    let totalSent = 0
    let totalFailed = 0
    
    // Process each sender with their assigned receivers
    for (let senderIndex = 0; senderIndex < senderWallets.length; senderIndex++) {
      const sender = senderWallets[senderIndex]
      
      // Calculate receiver range for this sender
      const startIndex = senderIndex * receiversPerSender
      const endIndex = Math.min(startIndex + receiversPerSender, allReceiverAddresses.length)
      const receiverAddresses = allReceiverAddresses.slice(startIndex, endIndex)
      
      // Skip if no receivers assigned
      if (receiverAddresses.length === 0) {
        console.log(`\n💼 Sender ${senderIndex + 1}: ${sender.publicKey.toBase58()}`)
        console.log(`  ⚠️  No receivers assigned to this sender`)
        continue
      }
      
      console.log(`\n💼 Sender ${senderIndex + 1}: ${sender.publicKey.toBase58()}`)
      console.log(`  📥 Assigned receivers: ${receiverAddresses.length} (index ${startIndex + 1} to ${endIndex})`)
      
      // Get token balance
      const balance = await getTokenBalance(connection, sender.publicKey, tokenMint)
      
      if (balance.amount.eq(new BN(0))) {
        console.log(`  ⚠️  No tokens to send`)
        continue
      }
      
      console.log(`  💰 Balance: ${balance.amount.toNumber() / Math.pow(10, balance.decimals)} tokens`)
      
      // Check SOL balance for fees
      const solBalance = await connection.getBalance(sender.publicKey)
      const requiredSol = 0.003 * receiverAddresses.length * 1e9 // 0.003 SOL per transaction
      
      if (solBalance < requiredSol) {
        console.log(`  ❌ Insufficient SOL for fees. Have: ${solBalance/1e9} SOL, Need: ${requiredSol/1e9} SOL`)
        continue
      }
      console.log(`  ⛽ SOL balance: ${solBalance/1e9} SOL (sufficient)`)
      
      // Calculate amount per receiver
      const amountPerReceiver = balance.amount.div(new BN(receiverAddresses.length))
      const remainder = balance.amount.mod(new BN(receiverAddresses.length))
      
      console.log(`  💸 Amount per receiver: ${amountPerReceiver.toNumber() / Math.pow(10, balance.decimals)} tokens`)
      console.log(`\n  Starting transfers...`)
      console.log('  ' + '─'.repeat(56))
      
      let successCount = 0
      let failCount = 0
      
      // Send to each assigned receiver
      for (let i = 0; i < receiverAddresses.length; i++) {
        const receiverAddress = receiverAddresses[i]
        const receiverAta = getAssociatedTokenAddressSync(tokenMint, receiverAddress)
        
        // Last receiver gets remainder
        const amount = i === receiverAddresses.length - 1 
          ? amountPerReceiver.add(remainder)
          : amountPerReceiver
        
        if (amount.eq(new BN(0))) continue
        
        try {
          const globalIndex = startIndex + i + 1
          process.stdout.write(`  [${globalIndex}] → ${receiverAddress.toBase58().slice(0, 8)}...`)
          
          const transaction = new Transaction()
          
          // Check if ATA exists
          const ataInfo = await connection.getAccountInfo(receiverAta)
          if (!ataInfo) {
            transaction.add(
              createAssociatedTokenAccountIdempotentInstruction(
                sender.publicKey,
                receiverAta,
                receiverAddress,
                tokenMint
              )
            )
          }
          
          // Add transfer
          transaction.add(
            createTransferInstruction(
              balance.ata,
              receiverAta,
              sender.publicKey,
              amount.toNumber()
            )
          )
          
          // Send transaction
          const signature = await sendAndConfirmTransaction(
            connection,
            transaction,
            [sender],
            {
              skipPreflight: false,
              commitment: 'confirmed'
            }
          )
          
          console.log(` ✅ Sent ${amount.toNumber() / Math.pow(10, balance.decimals)} tokens`)
          console.log(`      Signature: ${signature.slice(0, 20)}...`)
          
          successCount++
          
          // Small delay between transfers
          await sleep(500)
          
        } catch (e: any) {
          console.log(` ❌ Error: ${e.message}`)
          failCount++
        }
      }
      
      console.log('  ' + '─'.repeat(56))
      console.log(`  📊 Results: ${successCount} successful, ${failCount} failed`)
      
      totalSent += successCount
      totalFailed += failCount
    }
    
    // Final summary
    console.log('\n' + '═'.repeat(60))
    console.log('📊 FINAL SUMMARY')
    console.log('═'.repeat(60))
    console.log(`✅ Total successful transfers: ${totalSent}`)
    console.log(`❌ Total failed transfers: ${totalFailed}`)
    console.log(`📥 Total receivers processed: ${totalSent + totalFailed}`)
    
    // Show final balances
    console.log('\n💰 Checking final balances...')
    let receiverCount = 0
    
    for (const receiverAddress of allReceiverAddresses) {
      const balance = await getTokenBalance(connection, receiverAddress, tokenMint)
      if (balance.amount.gt(new BN(0))) {
        receiverCount++
        if (receiverCount <= 5) { // Show only first 5 to avoid clutter
          console.log(`  ${receiverAddress.toBase58().slice(0, 8)}...: ${balance.amount.toNumber() / Math.pow(10, balance.decimals)} tokens`)
        }
      }
    }
    
    if (receiverCount > 5) {
      console.log(`  ... and ${receiverCount - 5} more receivers`)
    }
    
    console.log('\n✅ Distribution complete!')
  }
  
  main().catch(e => {
    console.error('Fatal error:', e)
    process.exit(1)
  })