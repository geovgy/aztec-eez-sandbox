import { cliName } from '../../src/cli-name.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getMessageHashFromIntent, SetPublicAuthwitContractInteraction } from '@aztec-labs/aztec.js/authorization';
import { BatchCall, Contract } from '@aztec-labs/aztec.js/contracts';
import { publishContractClass, publishInstance } from '@aztec-labs/aztec.js/deployment';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { TokenContract } from '@aztec-labs/noir-contracts.js/Token';
import { AuthRegistryArtifact, getStandardAuthRegistry } from '@aztec-labs/standard-contracts/auth-registry';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { encodeErrorResult, encodeFunctionData, erc20Abi, getContract, parseAbi, parseEventLogs, toHex, zeroHash, type Address, type Hex } from 'viem';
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
  const trader = client.wallet.account.address;
  const assetArtifact = artifact('SwapAsset', 'SwapVault');
  async function issue(symbol: string, supply: bigint) {
    const { contractAddress: address } = await mined(await client.wallet.deployContract({
      abi: assetArtifact.abi, bytecode: assetArtifact.bytecode.object, args: ['Asset ' + symbol, symbol, supply],
    }));
    assert.ok(address);
    return getContract({ address, abi: erc20Abi, client });
  }

  // This minimal network starts without the standard registry for public token spending approvals.
  const { instance, contractClass } = await getStandardAuthRegistry();
  if (!(await wallet.getContractClassMetadata(contractClass.id)).isContractClassPubliclyRegistered) {
    await (await publishContractClass(wallet, AuthRegistryArtifact)).send(adminTx);
  }
  if (!(await wallet.getContractMetadata(instance.address)).isContractPublished) {
    await publishInstance(wallet, instance).send(adminTx);
  }
  const appArtifact = loadContractArtifact(JSON.parse(readFileSync(
    new URL('./noir/target/eez_swap-TokenSwap.json', import.meta.url), 'utf8',
  )));
  const target = await registerEthereumProxy(az, vault.address);
  const { contract: app } = await Contract.deploy(wallet, appArtifact, [
    target.proxy, read('custom').router, BigInt(vault.address),
  ]).send(adminTx);
  const remote = await registerProxy(az, app.address.toString());
  await mined(await vault.write.bindProxy([remote.proxy]));
  const register = async (asset: Address, token: Hex, id?: Hex) => compose(az, {
    to: vault.address, data: encodeFunctionData({ abi: vault.abi, functionName: 'registerAsset', args: [asset, token] }),
  }, id);
  async function bind(asset: Address, symbol: string) {
    // The already deployed app controls the token from inception. The
    // vault's registration call installs both mappings atomically.
    const { contract: token } = await TokenContract.deploy(wallet, app.address, 'Backed ' + symbol, symbol, 0).send(adminTx);
    const local = token.address.toString();
    const settled = await register(asset, local);
    assert.equal(settled.status, 'settled');
    assert.deepEqual(settled.results, [local]);
    assert.equal(await vault.read.aztecToken([asset]), local);
    assert.equal((await vault.read.underlying([local])).toLowerCase(), asset.toLowerCase());
    assert.equal((await app.methods.token_for(BigInt(asset)).simulate({ from: alice })).result.toString(), local);
    assert.deepEqual(await register(asset, local, settled.id), settled);
    return token;
  }
  async function fundPool(a: Awaited<ReturnType<typeof issue>>, b: Awaited<ReturnType<typeof issue>>, x: bigint, y: bigint) {
    await mined(await vault.write.createPool([a.address, b.address]));
    const address = await vault.read.pool([a.address, b.address]);
    assert.equal(await vault.read.pool([b.address, a.address]), address);
    await mined(await a.write.transfer([address, x]));
    await mined(await b.write.transfer([address, y]));
    return getContract({ address, abi: artifact('SwapPool', 'SwapVault').abi, client });
  }
  const ercA = await issue('A', 1200n);
  const ercB = await issue('B', 2000n);
  const tokenA = await bind(ercA.address, 'A');
  const tokenB = await bind(ercB.address, 'B');
  const pool = await fundPool(ercA, ercB, 1000n, 2000n);
  await mined(await ercA.write.approve([vault.address, 100n]));
  const initial = await compose(az, { to: vault.address, data: encodeFunctionData({
    abi: vault.abi, functionName: 'deposit', args: [ercA.address, alice.toString(), 100n],
  }) });
  assert.equal(initial.status, 'settled');
  await tokenA.methods.transfer_to_private(alice, 100n).send(aliceTx);
  console.log('PASS registered two backed assets, funded the pool, deposited and shielded 100 A');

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

  const swapData = (input: Address, output: Address, sell: bigint, minimum: bigint) =>
    noirCalldata('swap(Field,Field,u128,u128)', [input, output, String(sell), String(minimum)]);
  const swap = (minimumOut: bigint) => swapData(ercA.address, ercB.address, amount, minimumOut);

  // Another trader changes the actual pool price after the composer quotes but before settlement.
  const firstQuote = await pool.read.quote([ercA.address, amount]);
  assert.equal(firstQuote, 58n);
  await mined(await ercA.write.approve([pool.address, 100n]));
  const checkpoint = await az.node.getCheckpointNumber();
  const failed = await composeAztec({
    ...az,
    async signAndSubmit(id, submit, feePayer) {
      await mined(await pool.write.swap([ercA.address, 100n, 181n]));
      assert.equal(await pool.read.quote([ercA.address, amount]), 48n);
      await assert.rejects(vault.simulate.swap([ercA.address, ercB.address, amount, firstQuote], { account: remote.proxy }), /minimum output/);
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

  const freshQuote = await pool.read.quote([ercA.address, amount]);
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

  // Extend this same deployment while there are claims on both assets.
  // Registration must agree on both chains before a pool can use the token.
  const ercC = await issue('C', 500n);
  const { contract: unrelated } = await TokenContract.deploy(wallet, operator, 'Unrelated', 'X', 0).send(adminTx);
  await assert.rejects(vault.simulate.registerAsset([ercC.address, unrelated.address.toString()], { account: payee }), /registrar only/);
  await assert.rejects(vault.simulate.registerAsset([ercC.address, tokenB.address.toString()], { account: trader }), /asset already registered/);
  await assert.rejects(vault.simulate.registerAsset([ercA.address, unrelated.address.toString()], { account: trader }), /asset already registered/);
  await assert.rejects(vault.simulate.createPool([ercC.address, ercB.address], { account: trader }), /invalid pair/);
  await assert.rejects(register(ercC.address, unrelated.address.toString()), /Outer call reverted/);
  assert.equal(await vault.read.aztecToken([ercC.address]), zeroHash);
  assert.equal((await app.methods.token_for(BigInt(ercC.address)).simulate({ from: alice })).result.toString(), zeroHash);
  const tokenC = await bind(ercC.address, 'C');
  const bc = await fundPool(ercB, ercC, 100n, 300n);
  await assert.rejects(vault.simulate.createPool([ercC.address, ercB.address], { account: trader }), /existing pair/);
  await assert.rejects(vault.simulate.createPool([ercC.address, ercC.address], { account: trader }), /invalid pair/);
  await assert.rejects(vault.simulate.createPool([ercA.address, ercC.address], { account: payee }), /registrar only/);
  await assert.rejects(bc.read.quote([ercA.address, 1n]), /unsupported input/);
  await assert.rejects(app.methods.swap(BigInt(ercC.address), BigInt(ercC.address), 1n, 1n)
    .simulate({ from: alice }), /invalid swap/);
  console.log('PASS added a third backing asset and a second pool with atomic, one-to-one registration');

  const startB = supply - 2n;
  async function checkBC(b: bigint, c: bigint, soldC: bigint, {
    traderSoldB = 0n, bobSoldB = 0n, bobC = 0n,
  } = {}) {
    const check = async (asset: typeof ercA, token: TokenContract, balance: bigint, expected: bigint, reserves: bigint, surplus: bigint) => {
      assert.equal((await token.methods.balance_of_public(alice).simulate({ from: alice })).result, balance);
      assert.equal((await token.methods.total_supply().simulate({ from: alice })).result, expected);
      assert.equal(await vault.read.backing([asset.address]), expected);
      assert.equal(await asset.read.balanceOf([vault.address]), expected + surplus);
      assert.equal(await asset.read.balanceOf([bc.address]), reserves);
      assert.equal(await asset.read.allowance([vault.address, bc.address]), 0n);
    };
    await check(ercB, tokenB, b, startB + b - bobSoldB, 100n - b + bobSoldB + traderSoldB, 2n);
    await check(ercC, tokenC, c, c + bobC, 300n + soldC - c - bobC, 0n);
    assert.equal(await ercC.read.balanceOf([trader]), 200n - soldC);
    assert.equal(await ercB.read.balanceOf([trader]), 59n - traderSoldB);
    assert.equal(await bobBalance(), credited - redeemed - 1n - bobSoldB);
    assert.equal((await tokenC.methods.balance_of_public(bob).simulate({ from: bob })).result, bobC);
    assert.deepEqual(await balances(tokenA, ercA), swapped.a);
    assert.equal(await ercB.read.balanceOf([pool.address]), swapped.b.reserve);
  }
  function checkSwap(logs: Awaited<ReturnType<typeof mined>>['logs'], input: Address, output: Address, amountIn: bigint, amountOut: bigint) {
    const events = parseEventLogs({ abi: vault.abi, eventName: 'Swapped', logs });
    assert.equal(events.length, 1);
    const event = events[0].args;
    assert.deepEqual([event.input.toLowerCase(), event.output.toLowerCase(), event.amountIn, event.amountOut],
      [input.toLowerCase(), output.toLowerCase(), amountIn, amountOut]);
  }
  await checkBC(0n, 0n, 0n);
  await mined(await ercC.write.approve([vault.address, 30n]));
  await assert.rejects(vault.simulate.swapAndDeposit([ercC.address, ercA.address, 30n, 1n, alice.toString()], { account: trader }), /unknown pair/);
  const fromL1 = (recipient: Hex, id?: Hex) => compose(az, { to: vault.address, data: encodeFunctionData({
    abi: vault.abi, functionName: 'swapAndDeposit', args: [ercC.address, ercB.address, 30n, 9n, recipient],
  }) }, id);
  await assert.rejects(fromL1(alias), (e: Error) => e.cause === invalidRecipient);
  assert.equal(await ercC.read.allowance([trader, vault.address]), 30n);
  await checkBC(0n, 0n, 0n);
  const fromTrader = await fromL1(alice.toString());
  assert.equal(fromTrader.status, 'settled');
  assert.deepEqual(fromTrader.results.map(BigInt), [startB + 9n]);
  const { logs } = await mined(fromTrader.applicationTx);
  checkSwap(logs, ercC.address, ercB.address, 30n, 9n);
  const creditedSwap = parseEventLogs({ abi: vault.abi, eventName: 'Deposited', logs });
  assert.equal(creditedSwap.length, 1);
  assert.equal(creditedSwap[0].args.recipient, alice.toString());
  assert.equal(creditedSwap[0].args.amount, 9n);
  assert.equal(await ercC.read.allowance([trader, vault.address]), 0n);
  await checkBC(9n, 0n, 30n);
  assert.deepEqual(await fromL1(alice.toString(), fromTrader.id), fromTrader);
  await checkBC(9n, 0n, 30n);
  console.log('PASS Ethereum C to B swap rolls back a failed credit, then mints exactly once on Aztec');

  async function approveSwap(owner: typeof alice, token: TokenContract, amount: bigint) {
    const nonce = await nextNonce(owner);
    await (await SetPublicAuthwitContractInteraction.create(wallet, owner, {
      caller: app.address, action: token.methods.burn_public(owner, amount, nonce),
    }, true)).send({ wait: checkpointWait });
    assert.equal(await authorized(owner, token, amount, nonce), true);
  }
  async function fromL2(owner: typeof alice, input: typeof ercA, token: TokenContract, output: typeof ercA,
    amount: bigint, expected: bigint) {
    const nonce = await nextNonce(owner);
    assert.equal(await bc.read.quote([input.address, amount]), expected);
    const data = await swapData(input.address, output.address, amount, expected);
    const sender = owner.toString();
    const receipt = await composeAztec(az, remote.noirApp, data, undefined, sender);
    assert.equal(read('intent-' + receipt.id).directAztecSender, sender);
    assert.equal(receipt.status, 'settled');
    assert.deepEqual(receipt.results.map(BigInt), [expected]);
    checkSwap((await mined(receipt.ethereumTx)).logs, input.address, output.address, amount, expected);
    const calls = read('intent-' + receipt.id).tree;
    assert.deepEqual(calls.map((c: { parent: number; isStatic: boolean }) => [c.parent, c.isStatic]),
      [[0, false], [1, true], [1, true]]);
    assert.equal(await nextNonce(owner), nonce + 1n);
    assert.equal(await authorized(owner, token, amount, nonce), false);
    assert.deepEqual(await composeAztec(az, remote.noirApp, data, receipt.id, sender), receipt);
    return { id: receipt.id, sender, to: remote.noirApp, data };
  }
  await approveSwap(alice, tokenB, 9n);
  await fromL2(alice, ercB, tokenB, ercC, 9n, 29n);
  await checkBC(0n, 29n, 30n);
  await approveSwap(alice, tokenC, 15n);
  await fromL2(alice, ercC, tokenC, ercB, 15n, 4n);
  await checkBC(4n, 14n, 30n);
  console.log('PASS both directions on the new pool reconcile nested supply reads and preserve the first pool');

  // The two wallets now have the same next nonce. Give both accounts a
  // pending approval for 4 B and exercise them in the opposite order.
  const common = await nextNonce();
  assert.equal(await nextNonce(bob), common);
  const sell = 4n;
  const quoteBC = () => bc.read.quote([ercB.address, sell]);
  assert.equal(await quoteBC(), 12n);
  const offer = await swapData(ercB.address, ercC.address, sell, 12n);
  await approveSwap(alice, tokenB, sell);
  await assert.rejects(composeAztec(az, remote.noirApp, offer, undefined, bob.toString()), /\bunauthorized\b/i);
  assert.equal(await authorized(alice, tokenB, sell, common), true);
  assert.equal(await authorized(bob, tokenB, sell, common), false);
  assert.equal(await nextNonce(bob), common);
  await checkBC(4n, 14n, 30n);
  await approveSwap(bob, tokenB, sell);
  await mined(await ercB.write.approve([bc.address, 24n]));
  const bobCheckpoint = await az.node.getCheckpointNumber();
  const rejected = await composeAztec({
    ...az,
    async signAndSubmit(id, submit, feePayer) {
      assert.equal(read('intent-' + id).directAztecSender, bob.toString());
      await mined(await bc.write.swap([ercB.address, 24n, 63n]));
      assert.equal(await quoteBC(), 8n);
      return az.signAndSubmit(id, submit, feePayer);
    },
  }, remote.noirApp, offer, undefined, bob.toString());
  assert.equal(rejected.status, 'reverted');
  assert.ok(has('attempt-' + rejected.id));
  assert.equal(await az.node.getCheckpointNumber(), bobCheckpoint);
  for (const owner of [alice, bob]) {
    assert.equal(await nextNonce(owner), common);
    assert.equal(await authorized(owner, tokenB, sell, common), true);
  }
  // The independent trader sold 24 B for 63 C. The earlier 30 C sale
  // leaves the trader with a net gain of 33 C.
  const afterTrade = { traderSoldB: 24n, bobSoldB: 0n, bobC: 0n };
  await checkBC(4n, 14n, -33n, afterTrade);
  console.log('PASS an unauthorized swap and a stale Bob quote preserve both owners’ approvals');

  const bobsSwap = await fromL2(bob, ercB, tokenB, ercC, sell, 8n);
  const afterBob = { ...afterTrade, bobSoldB: sell, bobC: 8n };
  assert.equal(await nextNonce(), common);
  assert.equal(await authorized(alice, tokenB, sell, common), true);
  await assert.rejects(composeAztec(az, remote.noirApp, bobsSwap.data, bobsSwap.id, alice.toString()), /Operation ID conflict/);
  await assert.rejects(composeAztec(az, remote.noirApp, bobsSwap.data, undefined, bob.toString()), /\bunauthorized\b/i);
  await checkBC(4n, 14n, -33n, afterBob);
  await fromL2(alice, ercB, tokenB, ercC, sell, 7n);
  assert.equal(await nextNonce(bob), common + 1n);
  await checkBC(0n, 21n, -33n, afterBob);
  console.log('PASS Bob and Alice independently swapped 4 B for 8 C and 7 C with matching nonces');

  const deploymentFile = 'swap-deployment-' + swapId;
  save(deploymentFile, {
    ...remote, evmApp: vault.address, vaultProxy: target.proxy, router: target.router, pool: pool.address, ercA: ercA.address, ercB: ercB.address,
    ercC: ercC.address, tokenC: tokenC.address.toString(), poolBC: bc.address,
    tokenA: tokenA.address.toString(), tokenB: tokenB.address.toString(), alice: alice.toString(),
  });
  save('swap-request', swapRequest);
  save('swap-request-bob', bobsSwap);
  console.log('Retrieve the settled swap receipt with');
  console.log(`${cliName} compose --chain aztec --id ${swapId} ${remote.noirApp} 'swap(Field,Field,u128,u128)' ${ercA.address} ${ercB.address} ${amount} ${freshQuote}`);
} finally {
  await az.wallet.stop();
}
