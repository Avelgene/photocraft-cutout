#![no_std]

pc_trigger_common::define_photocraft_trigger!(
    r#"{"id":"com.photocraftcutout.layer","name":"Cutout: Cutout Layer","version":"1.0.0","kind":"filter","author":"PhotoCraft Cutout","description":"Remove background using the active model in PhotoCraft Cutout and place as a new transparent cutout layer. Requires PhotoCraft Cutout (Avelgene/photocraft-cutout) running.","params":{},"overlap":0,"area":"content"}"#
);
