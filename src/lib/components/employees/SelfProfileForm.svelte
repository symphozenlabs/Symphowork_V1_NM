<script lang="ts">
 import Input from '../ui/Input.svelte';import Button from '../ui/Button.svelte';import{mutation}from '$lib/client/api';import{notify}from '$lib/client/toast';import{untrack}from 'svelte';import{page}from '$app/state';import{isSuspendedContext,type Context}from '$lib/auth/policy';
 let{initial}:{initial:{firstName:string;lastName:string;middleName?:string|null;personalEmail:string|null;phone:string|null}}=$props();
 const isReadOnly=$derived(isSuspendedContext((page?.data as {context?:Context}|undefined)?.context));
 let form=$state(untrack(()=>({firstName:initial.firstName,middleName:initial.middleName??'',lastName:initial.lastName,personalEmail:initial.personalEmail??'',phone:initial.phone??''})));
 let message=$state(''),saving=$state(false),failure=$state(false);
 const fields=[['firstName','First name'],['middleName','Middle name'],['lastName','Last name'],['personalEmail','Personal email'],['phone','Phone']]as const;
 async function submit(e:SubmitEvent){e.preventDefault();if(saving||isReadOnly)return;
 if(!form.firstName.trim() || !form.lastName.trim()){message='First name and last name are required.';failure=true;return;}
 saving=true;message='';failure=false;try{await mutation('/api/app/me/employee','PATCH',form);message='Profile updated.';notify('Your employee details were saved.','success');}catch(e){message=(e as Error).message;failure=true;notify(message,'error');}finally{saving=false;}}
</script>
<form onsubmit={submit} class="space-y-4">{#if isReadOnly}<p role="status" class="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">Your account is suspended (read-only). Profile edits are disabled.</p>{/if}{#each fields as [key,label]}<label class="block text-sm font-semibold">{label}<Input bind:value={form[key]} type={key==='personalEmail'?'email':'text'} required={key==='firstName'||key==='lastName'} maxlength={key==='phone'?40:key==='personalEmail'?undefined:80} disabled={saving||isReadOnly} class="mt-2"/></label>{/each}{#if message}<p role={failure?'alert':'status'} class="text-sm text-muted">{message}</p>{/if}{#if !isReadOnly}<Button type="submit" disabled={saving}>{saving?'Saving…':'Save permitted details'}</Button>{/if}</form>

