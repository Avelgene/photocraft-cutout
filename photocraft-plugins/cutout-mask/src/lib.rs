#![no_std]

pc_trigger_common::define_photocraft_trigger!(
    r#"{"id":"com.photocraftcutout.mask","name":"Cutout: Mask","version":"1.0.0","kind":"filter","author":"PhotoCraft Cutout","description":"Remove background using the active Cutout model and apply as a non-destructive Layer Mask.","params":{},"overlap":0,"area":"content"}"#
);
