#![no_std]

pc_trigger_common::define_photocraft_trigger!(
    r#"{"id":"com.photocraftcutout.editor","name":"Cutout: Open in Editor","version":"1.0.0","kind":"filter","author":"PhotoCraft Cutout","description":"Send the active layer to PhotoCraft Cutout for model selection, touch-up brush, and edge refinement. Requires PhotoCraft Cutout (Avelgene/photocraft-cutout) running.","params":{},"overlap":0,"area":"content"}"#
);
