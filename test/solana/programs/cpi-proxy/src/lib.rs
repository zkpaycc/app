#![cfg_attr(target_os = "solana", no_std)]

use core::mem::MaybeUninit;
use pinocchio::{
    cpi::invoke_signed_with_bounds,
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    AccountView, Address, ProgramResult,
};

pinocchio::program_entrypoint!(process_instruction);

#[cfg(target_os = "solana")]
pinocchio::no_allocator!();

#[cfg(target_os = "solana")]
pinocchio::nostd_panic_handler!();

const MAX_ACCOUNTS: usize = 16;

/// Calls the program in account 0 with the remaining accounts and the same instruction data.
pub fn process_instruction(
    _program_id: &Address,
    accounts: &mut [AccountView],
    instruction_data: &[u8],
) -> ProgramResult {
    let [target, forwarded @ ..] = &*accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if forwarded.len() > MAX_ACCOUNTS {
        return Err(ProgramError::InvalidArgument);
    }

    let mut metas = [const { MaybeUninit::<InstructionAccount>::uninit() }; MAX_ACCOUNTS];
    let mut views = [const { MaybeUninit::<&AccountView>::uninit() }; MAX_ACCOUNTS];
    for (i, account) in forwarded.iter().enumerate() {
        metas[i].write(InstructionAccount::from(account));
        views[i].write(account);
    }

    // SAFETY: the loop above initialized the first `forwarded.len()` entries of both arrays.
    let (metas, views) = unsafe {
        (
            core::slice::from_raw_parts(metas.as_ptr().cast(), forwarded.len()),
            core::slice::from_raw_parts(views.as_ptr().cast::<&AccountView>(), forwarded.len()),
        )
    };

    invoke_signed_with_bounds::<MAX_ACCOUNTS, _>(
        &InstructionView {
            program_id: target.address(),
            accounts: metas,
            data: instruction_data,
        },
        views,
        &[],
    )
}
