import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getMessageHashFromIntent, SetPublicAuthwitContractInteraction } from '@aztec-labs/aztec.js/authorization';
import { BatchCall, Contract } from '@aztec-labs/aztec.js/contracts';
import { publishContractClass, publishInstance } from '@aztec-labs/aztec.js/deployment';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { TokenContract } from '@aztec-labs/noir-contracts.js/Token';
import { AuthRegistryArtifact, getStandardAuthRegistry } from '@aztec-labs/standard-contracts/auth-registry';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { encodeErrorResult, encodeFunctionData, erc20Abi, getContract, parseAbi, parseEventLogs, toHex, type Hex } from 'viem';
import { abis } from '../../out/demo-abis.ts';
import { aztec, checkpointWait } from '../../src/aztec.ts';
import { composeAztec, noirCalldata, registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { compose, registerProxy, requireDiscovery } from '../../src/custom.ts';
import { ethereum, ethereumAccounts, evmWallet } from '../../src/ethereum.ts';
import { newId } from '../../src/operations.ts';
import { artifact, has, read, save } from '../../src/state.ts';

requireDiscovery();
const az = await aztec();
try {
  const { wallet, user: alice, operator } = az;
  const adminTx = { from: operator, wait: checkpointWait };
  const aliceTx = { from: alice, wait: checkpointWait };
  const rpc = ethereum();
  const client = { public: rpc, wallet: evmWallet() };
  async function mined(hash: Hex) {
    const receipt = await rpc.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success', hash);
    return receipt;
  }

  const vaultArtifact = artifact('SwapVault');
  const { contractAddress } = await mined(await client.wallet.deployContract({
    abi: vaultArtifact.abi, bytecode: vaultArtifact.bytecode.object,
  }));
  assert.ok(contractAddress);
  const vault = getContract({ address: contractAddress, abi: vaultArtifact.abi, client });
  const pool = getContract({ address: await vault.read.pool(), abi: artifact('SwapPool', 'SwapVault').abi, client });
  const ercA = getContract({ address: await vault.read.tokenA(), abi: erc20Abi, client });
  const ercB = getContract({ address: await vault.read.tokenB(), abi: erc20Abi, client });

  // This minimal network starts without the standard registry for public token spending approvals.
  const { instance, contractClass } = await getStandardAuthRegistry();
  if (!(await wallet.getContractClassMetadata(contractClass.id)).isContractClassPubliclyRegistered) {
    await (await publishContractClass(wallet, AuthRegistryArtifact)).send(adminTx);
  }
  if (!(await wallet.getContractMetadata(instance.address)).isContractPublished) {
    await publishInstance(wallet, instance).send(adminTx);
  }
  const { contract: tokenA } = await TokenContract.deploy(wallet, operator, 'Backed A', 'A', 0).send(adminTx);
  const { contract: tokenB } = await TokenContract.deploy(wallet, operator, 'Backed B', 'B', 0).send(adminTx);
  const appArtifact = loadContractArtifact(JSON.parse(readFileSync(
    new URL('./noir/target/eez_swap-TokenSwap.json', import.meta.url), 'utf8',
  )));
  const target = await registerEthereumProxy(az, vault.address);
  const { contract: app } = await Contract.deploy(wallet, appArtifact, [
    target.proxy, alice, tokenA.address, tokenB.address,
    read('custom').router, BigInt(vault.address), BigInt(ercA.address), BigInt(ercB.address),
  ]).send(adminTx);
  const remote = await registerProxy(az, app.address.toString());
  await mined(await vault.write.bindProxy([remote.proxy]));
  await tokenA.methods.mint_to_private(alice, 100n).send(adminTx);
  await new BatchCall(wallet, [
    tokenA.methods.set_minter(app.address, true),
    tokenA.methods.set_minter(operator, false),
    tokenB.methods.set_minter(app.address, true),
    tokenB.methods.set_minter(operator, false),
  ]).send(adminTx);
  async function balances(token: TokenContract, erc: typeof ercA) {
    const [privateBalance, publicBalance, supply, backing, reserve] = await Promise.all([
      token.methods.balance_of_private(alice).simulate({ from: alice }),
      token.methods.balance_of_public(alice).simulate({ from: alice }),
      token.methods.total_supply().simulate({ from: alice }),
      erc.read.balanceOf([vault.address]), erc.read.balanceOf([pool.address]),
    ]);
    assert.equal(supply.result, backing, 'Aztec supply must equal the underlying ERC-20 in the vault');
    return { private: privateBalance.result, public: publicBalance.result, backing, reserve };
  }
  async function state() {
    return { a: await balances(tokenA, ercA), b: await balances(tokenB, ercB) };
  }

  const amount = 30n;
  const staleId = newId();
  const swapId = newId();
  const bob = az.alternate;
  const trader = client.wallet.account.address;
  const nextNonce = async (owner = alice) => BigInt((await app.methods.next_burn_nonce(owner).simulate({ from: owner })).result);
  const auth = Contract.at(instance.address, AuthRegistryArtifact, wallet);
  const authorized = async (owner: typeof alice, token: TokenContract, amount: bigint, nonce: bigint) => {
    const hash = await getMessageHashFromIntent({ caller: app.address, action: token.methods.burn_public(owner, amount, nonce) },
      await wallet.getChainInfo());
    return (await auth.methods.is_consumable(owner, hash).simulate({ from: owner })).result;
  };
  const nonce = await nextNonce();
  const burnApproval = await SetPublicAuthwitContractInteraction.create(wallet, alice, {
    caller: app.address, action: tokenA.methods.burn_public(alice, amount, nonce),
  }, true);
  await new BatchCall(wallet, [
    tokenA.methods.transfer_to_public(alice, alice, amount, 0),
    burnApproval,
  ]).send(aliceTx);
  const unshielded = await state();
  assert.deepEqual(unshielded, {
    a: { private: 70n, public: 30n, backing: 100n, reserve: 1000n },
    b: { private: 0n, public: 0n, backing: 0n, reserve: 2000n },
  });
  console.log('Unshielded 30 A from Alice’s private balance', unshielded);

  // Alice's approval must remain usable while Bob deposits and withdraws
  // a different amount of the same asset, using his own nonce.
  await mined(await ercA.write.approve([vault.address, 3n]));
  const direct = await compose(az, { to: vault.address, data: encodeFunctionData({
    abi: vault.abi, functionName: 'deposit', args: [ercA.address, bob.toString(), 3n],
  }) });
  assert.equal(direct.status, 'settled');
  assert.equal((await tokenA.methods.balance_of_public(bob).simulate({ from: bob })).result, 3n);
  assert.equal((await state()).a.backing, 103n);
  const bobNonce = await nextNonce(bob);
  await (await SetPublicAuthwitContractInteraction.create(wallet, bob, {
    caller: app.address, action: tokenA.methods.burn_public(bob, 3n, bobNonce),
  }, true)).send({ wait: checkpointWait });
  const takeA = await noirCalldata('withdraw(Field,Field,u128)', [ercA.address, trader, '3']);
  assert.equal((await composeAztec(az, remote.noirApp, takeA, undefined, bob.toString())).status, 'settled');
  assert.equal(await ercA.read.balanceOf([trader]), 100n);
  assert.equal(await nextNonce(bob), bobNonce + 1n);
  assert.equal(await nextNonce(), nonce);
  assert.equal(await authorized(alice, tokenA, amount, nonce), true);
  assert.equal(await authorized(bob, tokenA, 3n, bobNonce), false);
  assert.deepEqual(await state(), unshielded);
  console.log('PASS direct A deposit and redemption preserve a different wallet’s pending approval');

  const swap = (minimumOut: bigint) => noirCalldata('swap(u128,u128)', [amount.toString(), minimumOut.toString()]);

  // Another trader changes the actual pool price after the composer quotes but before settlement.
  const firstQuote = await pool.read.quote([amount]);
  assert.equal(firstQuote, 58n);
  await mined(await ercA.write.approve([pool.address, 100n]));
  const checkpoint = await az.node.getCheckpointNumber();
  const failed = await composeAztec({
    ...az,
    async signAndSubmit(id, submit, feePayer) {
      await mined(await pool.write.swap([100n, 181n]));
      assert.equal(await pool.read.quote([amount]), 48n);
      await assert.rejects(vault.simulate.swap([amount, firstQuote], { account: remote.proxy }), /minimum output/);
      return az.signAndSubmit(id, submit, feePayer);
    },
  }, remote.noirApp, await swap(firstQuote), staleId);
  assert.equal(failed.status, 'reverted');
  assert.ok(has('attempt-' + staleId), 'the publisher must have attempted the quoted settlement');
  assert.equal(await az.node.getCheckpointNumber(), checkpoint);
  assert.equal(await nextNonce(), nonce);
  assert.deepEqual(await state(), {
    a: { ...unshielded.a, reserve: 1100n }, b: { ...unshielded.b, reserve: 1819n },
  });
  console.log('PASS the swap requiring', firstQuote.toString(), 'B reverted. Alice retained 30 public A.');

  const freshQuote = await pool.read.quote([amount]);
  const swapRequest = { to: remote.noirApp, data: await swap(freshQuote), id: swapId };
  const receipt = await composeAztec(az, swapRequest.to, swapRequest.data, swapId);
  assert.equal(receipt.status, 'settled');
  assert.equal(receipt.results.length, 1);
  const output = BigInt(receipt.results[0]);
  assert.equal(output, freshQuote);
  const swapped = await state();
  assert.equal(await nextNonce(), nonce + 1n);
  assert.deepEqual(swapped, {
    a: { private: 70n, public: 0n, backing: 70n, reserve: 1130n },
    b: { private: 0n, public: output, backing: output, reserve: 1819n - output },
  });
  assert.deepEqual(await composeAztec(az, swapRequest.to, swapRequest.data, swapId), receipt);
  console.log('Aztec -> Ethereum, swapped 30 A for', output.toString(), 'B through EEZ', receipt);

  await tokenB.methods.transfer_to_private(alice, output).send(aliceTx);
  assert.deepEqual(await state(), { ...swapped, b: { ...swapped.b, public: 0n, private: output } });
  console.log('Shielded', output.toString(), 'B into Alice’s private balance');

  await tokenB.methods.transfer_in_private(alice, operator, 1n, 0).send(aliceTx);
  assert.deepEqual(await state(), { ...swapped, b: { ...swapped.b, public: 0n, private: output - 1n } });
  const recipient = await tokenB.methods.balance_of_private(operator).simulate({ from: operator });
  assert.equal(recipient.result, 1n);
  console.log('PASS Alice spent 1 B privately and retains', (output - 1n).toString(), 'private B');

  // The independent Ethereum trader owns 181 B. Deposit 19 for another
  // Aztec wallet, then let that wallet redeem 7 to a third-party L1 address.
  const payee = ethereumAccounts()[3].address;
  const credited = 19n, redeemed = 7n;
  const bobBalance = async () => (await tokenB.methods.balance_of_public(bob).simulate({ from: bob })).result;
  async function reconcile(net: bigint) {
    const now = await state(); // Also checks both total supplies against escrow.
    assert.deepEqual(now.a, swapped.a);
    assert.deepEqual(now.b, { ...swapped.b, private: output - 1n, public: 0n, backing: output + net });
    assert.equal(await bobBalance(), net);
    assert.equal(await ercB.read.balanceOf([trader]), net === 0n ? 181n : 181n - credited);
    assert.equal(await ercB.read.balanceOf([payee]), net === 0n ? 0n : credited - net);
    assert.equal(await ercB.read.totalSupply(), 2000n);
    assert.equal(await ercA.read.totalSupply(), 1200n);
    assert.equal((await tokenB.methods.balance_of_private(operator).simulate({ from: operator })).result, 1n);
  }
  const deposit = { to: vault.address, data: encodeFunctionData({ abi: vault.abi, functionName: 'retryDeposit',
    args: [ercB.address, bob.toString(), credited] }) };
  const allowance = () => ercB.read.allowance([trader, vault.address]);
  await assert.rejects(vault.simulate.release([ercB.address, payee, 1n], { account: trader }), /EEZ proxy only/);
  await assert.rejects(vault.simulate.deposit([pool.address, bob.toString(), credited], { account: trader }), /unsupported asset/);
  assert.equal(await allowance(), 0n);
  const missingAllowance = encodeErrorResult({
    abi: parseAbi(['error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)']),
    errorName: 'ERC20InsufficientAllowance', args: [vault.address, 0n, credited],
  });
  await assert.rejects(compose(az, deposit), (e: Error) => e.cause === missingAllowance);
  await assert.rejects(app.methods.eez_receive(BigInt(vault.address), 0x962d2e4c, Array(17).fill(0n))
    .simulate({ from: bob }), /vault only/);
  await reconcile(0n);

  await mined(await ercB.write.approve([vault.address, credited]));
  const beforeDeposit = await az.node.getCheckpointNumber();
  // A modular reduction would silently turn this invalid recipient into Bob.
  const alias = toHex(Fr.MODULUS + BigInt(bob.toString()), { size: 32 });
  const errors = appArtifact.functions.find(f => f.name === 'public_dispatch')!.errorTypes;
  const invalidWord = Object.entries(errors).find(([, error]) =>
    error?.error_kind === 'string' && error.string === 'noncanonical word');
  assert.ok(invalidWord);
  const invalidRecipient = encodeErrorResult({ abi: parseAbi(['error AztecRevert(uint256[] data)']),
    errorName: 'AztecRevert', args: [[BigInt(invalidWord[0])]] });
  await assert.rejects(compose(az, { to: vault.address, data: encodeFunctionData({
    abi: vault.abi, functionName: 'deposit', args: [ercB.address, alias, credited],
  }) }), (e: Error) => e.cause === invalidRecipient);
  assert.equal(await allowance(), credited);
  assert.equal(await az.node.getCheckpointNumber(), beforeDeposit);
  await reconcile(0n);
  const revoked = await compose({
    ...az,
    async signAndSubmit(id, submit, feePayer) {
      await mined(await ercB.write.approve([vault.address, 0n]));
      return az.signAndSubmit(id, submit, feePayer);
    },
  }, deposit);
  assert.equal(revoked.status, 'reverted');
  assert.ok(has('attempt-' + revoked.id));
  assert.equal(await az.node.getCheckpointNumber(), beforeDeposit);
  assert.equal(await allowance(), 0n);
  await reconcile(0n);
  await mined(await ercB.write.approve([vault.address, credited]));
  const depositId = newId();
  const deposited = await compose(az, deposit, depositId);
  assert.equal(deposited.status, 'settled');
  assert.deepEqual(deposited.results.map(BigInt), [output + credited, output + credited]);
  const attempts = read('intent-' + depositId).tree;
  assert.deepEqual(attempts.map((row: { parent: number; isStatic: boolean; rollback: number }) =>
    [row.parent, row.isStatic, !!row.rollback]), [[0, false, true], [1, true, false], [0, false, false], [3, true, false]]);
  const events = parseEventLogs({ abi: vault.abi, eventName: 'Deposited', logs: (await mined(deposited.applicationTx)).logs });
  assert.equal(events.length, 1);
  assert.equal(events[0].args.amount, credited);
  assert.equal(events[0].args.recipient, bob.toString());
  assert.equal(await allowance(), 0n);
  await reconcile(credited);
  assert.deepEqual(await compose(az, deposit, depositId), deposited);
  await reconcile(credited);
  console.log('PASS rejected deposit, caught nested mint, one committed retry and idempotent replay');

  const withdrawal = await noirCalldata('withdraw(Field,Field,u128)', [ercB.address, payee, String(redeemed)]);
  const redeem = (id: Hex) => composeAztec(az, remote.noirApp, withdrawal, id, bob.toString());
  const beforeBurn = await nextNonce(bob);
  assert.equal(await authorized(bob, tokenB, redeemed, await nextNonce(bob)), false);
  await assert.rejects(redeem(newId()), /\bunauthorized\b/i);
  assert.equal(await nextNonce(bob), beforeBurn);
  await reconcile(credited);
  const approval = await SetPublicAuthwitContractInteraction.create(wallet, bob, {
    caller: app.address, action: tokenB.methods.burn_public(bob, redeemed, beforeBurn),
  }, true);
  await approval.send({ wait: checkpointWait });
  assert.equal(await authorized(bob, tokenB, redeemed, beforeBurn), true);
  // An oversized L1 address must fail before dispatch, even with a valid
  // burn approval. The owner can then use the same approval for the retry.
  await assert.rejects(app.methods.withdraw(BigInt(ercB.address), (1n << 160n) + BigInt(payee), redeemed)
    .simulate({ from: bob }), /invalid withdrawal/);
  assert.equal(await authorized(bob, tokenB, redeemed, beforeBurn), true);
  assert.equal(await nextNonce(bob), beforeBurn);
  await reconcile(credited);
  console.log('PASS noncanonical Aztec and oversized Ethereum recipients preserve allowance, burn approval and balances');
  // Exercise a withdrawal that succeeds in discovery and reaches the
  // publisher with a real burn. A stale registry root forces L1 to reject
  // the checkpoint. Restore the sandbox manager's root before retrying.
  const { manager, registry, rollupId } = read('deployment');
  const root = async () => (await rpc.readContract({ address: registry, abi: abis.EEZ,
    functionName: 'rollups', args: [BigInt(rollupId)] }))[1];
  const setRoot = (value: Hex) => client.wallet.writeContract({ address: manager, abi: abis.Rollup,
    functionName: 'setRoot', args: [value] }).then(mined);
  const parent = await root(), prior = await az.node.getCheckpointNumber();
  const staleWithdrawal = newId();
  let changed = false;
  try {
    const rejected = await composeAztec({
      ...az,
      async signAndSubmit(id, submit, feePayer) {
        assert.equal(read('intent-' + id).tree.length, 2);
        await setRoot(toHex(BigInt(parent) ^ 1n, { size: 32 }));
        changed = true;
        return az.signAndSubmit(id, submit, feePayer);
      },
    }, remote.noirApp, withdrawal, staleWithdrawal, bob.toString());
    assert.equal(rejected.status, 'reverted');
    assert.ok(has('attempt-' + staleWithdrawal), 'The quoted withdrawal must reach settlement');
  } finally {
    if (changed) await setRoot(parent);
  }
  assert.equal(await root(), parent);
  assert.equal(await az.node.getCheckpointNumber(), prior);
  assert.equal(await authorized(bob, tokenB, redeemed, beforeBurn), true);
  assert.equal(await nextNonce(bob), beforeBurn);
  await reconcile(credited);
  console.log('PASS rejected withdrawal preserves the burn approval, nonce, balances and backing for a retry');
  const redeemId = newId();
  const released = await redeem(redeemId);
  assert.equal(released.status, 'settled');
  assert.equal(BigInt(released.results[0]), output + credited - redeemed);
  assert.equal(read('intent-' + redeemId).tree.length, 2);
  const payouts = parseEventLogs({ abi: vault.abi, eventName: 'Released', logs: (await mined(released.ethereumTx)).logs });
  assert.equal(payouts.length, 1);
  assert.equal(payouts[0].args.recipient, payee);
  assert.equal(payouts[0].args.amount, redeemed);
  assert.equal(await authorized(bob, tokenB, redeemed, beforeBurn), false);
  assert.equal(await nextNonce(bob), beforeBurn + 1n);
  await reconcile(credited - redeemed);
  assert.deepEqual(await redeem(redeemId), released);
  assert.equal(await authorized(bob, tokenB, redeemed, await nextNonce(bob)), false);
  await assert.rejects(redeem(newId()), /\bunauthorized\b/i);
  await reconcile(credited - redeemed);
  console.log('PASS authorized withdrawal, nested supply check, ERC-20 payout and one-use burn approval');

  // The vault has no way to observe an unrelated Aztec burn until the
  // next callback. Neither form of excess collateral creates a new claim.
  await mined(await ercB.write.transfer([vault.address, 1n]));
  await tokenB.methods.burn_public(bob, 1n, 0n).send({ from: bob, wait: checkpointWait });
  assert.equal((await tokenB.methods.total_supply().simulate({ from: bob })).result, output + credited - redeemed - 1n);
  assert.equal(await vault.read.backing([ercB.address]), output + credited - redeemed);
  await mined(await ercB.write.approve([vault.address, 2n]));
  const extra = await compose(az, { to: vault.address, data: encodeFunctionData({
    abi: vault.abi, functionName: 'deposit', args: [ercB.address, bob.toString(), 2n],
  }) });
  assert.equal(extra.status, 'settled');
  const supply = (await tokenB.methods.total_supply().simulate({ from: bob })).result;
  assert.equal(supply, output + credited - redeemed + 1n);
  assert.equal(await vault.read.backing([ercB.address]), supply);
  assert.equal(await ercB.read.balanceOf([vault.address]), supply + 2n);
  assert.equal(await bobBalance(), credited - redeemed + 1n);
  const redeemExtra = await noirCalldata('withdraw(Field,Field,u128)', [ercB.address, payee, '2']);
  await (await SetPublicAuthwitContractInteraction.create(wallet, bob, {
    caller: app.address, action: tokenB.methods.burn_public(bob, 2n, await nextNonce(bob)),
  }, true)).send({ wait: checkpointWait });
  const extraPayout = await composeAztec(az, remote.noirApp, redeemExtra, undefined, bob.toString());
  assert.equal(extraPayout.status, 'settled');
  assert.equal(await vault.read.backing([ercB.address]), supply - 2n);
  assert.equal(await ercB.read.balanceOf([vault.address]), supply);
  assert.equal(await ercB.read.balanceOf([payee]), redeemed + 2n);
  assert.equal(await bobBalance(), credited - redeemed - 1n);
  assert.equal((await tokenB.methods.total_supply().simulate({ from: bob })).result, supply - 2n);
  console.log('PASS ERC-20 donation and voluntary Aztec burn leave two surplus units after deposit and redemption');

  const deploymentFile = 'swap-deployment-' + swapId;
  save(deploymentFile, {
    ...remote, evmApp: vault.address, vaultProxy: target.proxy, router: target.router, pool: pool.address, ercA: ercA.address, ercB: ercB.address,
    tokenA: tokenA.address.toString(), tokenB: tokenB.address.toString(), alice: alice.toString(),
  });
  save('swap-request', swapRequest);
  console.log('Retrieve the settled swap receipt with');
  console.log(`./eez compose --chain aztec --id ${swapId} ${remote.noirApp} 'swap(u128,u128)' ${amount} ${freshQuote}`);
} finally {
  await az.wallet.stop();
}
