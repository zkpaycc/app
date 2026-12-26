/// A coin whose issuer can freeze addresses and pause it.
module test_coin::test_coin;

use sui::coin_registry;

const SUPPLY: u64 = 1_000_000_000_000_000;

public struct TEST_COIN has drop {}

fun init(witness: TEST_COIN, ctx: &mut TxContext) {
    let (mut currency, mut treasury) = coin_registry::new_currency_with_otw(
        witness,
        6,
        b"TEST".to_string(),
        b"Test coin".to_string(),
        b"".to_string(),
        b"".to_string(),
        ctx,
    );
    transfer::public_transfer(currency.make_compliance_regulated(true, ctx), ctx.sender());
    transfer::public_transfer(treasury.mint(SUPPLY, ctx), ctx.sender());
    transfer::public_freeze_object(treasury);
    currency.finalize_and_delete_metadata_cap(ctx);
}
